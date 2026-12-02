from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from yandex_music import collection_artists


def test_import_public_artist_links():
    html = b"""
    <a href="/artist/42"><span>Artist A</span></a>
    <a href="/artist/42">Artist A</a>
    <a href="https://music.yandex.ru/artist/84">Artist B</a>
    <a href="https://example.com/artist/7">External artist</a>
    """
    with patch('yandex_music.requests.get') as request:
        request.return_value.__enter__.return_value = SimpleNamespace(
            status_code=200, iter_content=lambda **kwargs: [html],
        )
        result = collection_artists('https://music.yandex.ru/users/listener/artists')
    assert result == [{'id':'42', 'name':'Artist A'}, {'id':'84', 'name':'Artist B'}]
    request.assert_called_once_with(
        'https://music.yandex.ru/users/listener/artists',
        allow_redirects=False, stream=True, timeout=(4, 8),
    )


@pytest.mark.parametrize('url', [
    'https://music.yandex.ru@localhost/users/listener/artists',
    'http://music.yandex.ru/users/listener/artists',
    'https://music.yandex.ru/album/42/track/1',
])
def test_import_rejects_non_collection_urls(url):
    with patch('yandex_music.requests.get') as request, pytest.raises(HTTPException) as error:
        collection_artists(url)
    assert error.value.status_code == 422
    request.assert_not_called()
