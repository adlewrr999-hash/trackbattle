from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException

import catalog


@pytest.fixture
def upstream():
    clock = [100.0]
    with (
        patch.object(catalog.time, "monotonic", lambda: clock[0]),
        patch.object(catalog.time, "sleep", lambda delay: clock.__setitem__(0, clock[0] + delay)),
        patch.object(catalog.requests, "get") as request,
    ):
        yield catalog.MusicBrainz(), request, clock


def response(status, data=None, delay=None):
    return SimpleNamespace(
        status_code=status,
        headers={} if delay is None else {"Retry-After": str(delay)},
        json=lambda: data,
    )


def test_retries_and_caches_success(upstream):
    client, request, clock = upstream
    request.side_effect = [response(429, delay=3), response(503), response(200, {"artists": []})]
    assert client.get("artist", {"query": "test"}) == {"artists": []}
    assert clock[0] == pytest.approx(105.2)
    assert client.get("artist", {"query": "test"}) == {"artists": []}
    assert request.call_count == 3


def test_long_retry_after_sets_shared_cooldown(upstream):
    client, request, clock = upstream
    request.side_effect = [response(429, delay=60), response(200, {"recordings": []})]
    with pytest.raises(HTTPException) as limited:
        client.get("artist", {"query": "test"})
    assert limited.value.status_code == 429
    assert limited.value.headers["Retry-After"] == "60"
    clock[0] += 10
    with pytest.raises(HTTPException) as next_request:
        client.get("recording", {"query": "another"})
    assert next_request.value.headers["Retry-After"] == "50"
    assert request.call_count == 1
    clock[0] += 50
    assert client.get("recording", {"query": "another"}) == {"recordings": []}


def test_expired_cache_used_during_outage(upstream):
    client, request, clock = upstream
    data = {"recordings": [{"id": "existing"}]}
    request.side_effect = [response(200, data), *[response(503)] * 3]
    assert client.get("recording", {"query": "test"}) == data
    clock[0] += catalog.FRESH_SECONDS
    assert client.get("recording", {"query": "test"}) == data
    assert request.call_count == 4


def test_distinct_requests_are_spaced_and_forbidden_is_not_retried(upstream):
    client, request, clock = upstream
    request.side_effect = [response(200, {}), response(403)]
    assert client.get("artist", {"query": "first"}) == {}
    with pytest.raises(HTTPException, match="HTTP 403"):
        client.get("artist", {"query": "second"})
    assert clock[0] == pytest.approx(101.1)
    assert request.call_count == 2
