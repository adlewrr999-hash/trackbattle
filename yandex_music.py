"""Extract links exposed in public Yandex Music pages."""

import re
from html.parser import HTMLParser
from urllib.parse import urlsplit

import requests
from fastapi import HTTPException


HOSTS = {"music.yandex.ru", "music.yandex.com"}
ARTIST_PATH = re.compile(r"/artist/(\d{1,20})/?")
TRACK_PATH = re.compile(r"/album/(\d{1,20})/track/(\d{1,20})/?")
PROFILE_PATH = re.compile(r"/users/([\w.@-]{1,100})(?:/artists)?/?", re.ASCII)


class PublicPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.artists = {}
        self.tracks = {}
        self.heading = ""
        self.link = None
        self.label = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "meta" and (attrs.get("property") == "og:title" or attrs.get("name") == "title"):
            self.heading = attrs.get("content") or self.heading
        if tag != "a":
            return
        try:
            parts = urlsplit(attrs.get("href") or "")
        except ValueError:
            return
        self.link = None
        if not parts.netloc or (parts.scheme == "https" and parts.netloc in HOSTS):
            self.link = ARTIST_PATH.fullmatch(parts.path) or TRACK_PATH.fullmatch(parts.path)
        self.label = []

    def handle_data(self, data):
        if self.link:
            self.label.append(data)

    def handle_endtag(self, tag):
        if tag != "a" or not self.link:
            return
        name = " ".join(" ".join(self.label).split())
        if self.link.re is ARTIST_PATH and 0 < len(name) <= 150:
            self.artists.setdefault(self.link[1], name)
        elif self.link.re is TRACK_PATH and 0 < len(name) <= 500:
            self.tracks.setdefault(self.link[2], (self.link[1], name))
        self.link = None


def public_page(url):
    try:
        with requests.get(url, allow_redirects=False, stream=True, timeout=(4, 8)) as response:
            if response.status_code != 200:
                raise HTTPException(502, "Яндекс Музыка не предоставила открытую страницу.")
            content = bytearray()
            for chunk in response.iter_content(chunk_size=16384):
                content.extend(chunk)
                if len(content) > 2_000_000:
                    raise HTTPException(502, "Страница Яндекс Музыки слишком большая для импорта.")
    except requests.RequestException as error:
        raise HTTPException(503, "Не удалось подключиться к Яндекс Музыке.") from error
    page = PublicPage()
    page.feed(content.decode("utf-8", errors="replace"))
    return page


def artist_page_name(page, artist_id):
    heading = page.artists.get(artist_id) or re.split(
        r"\s+[—–|]\s+|\s*[:.]?\s*(?:слушать|на Яндекс Музыке)\b",
        page.heading, maxsplit=1, flags=re.IGNORECASE,
    )[0].strip()
    if not heading or len(heading) > 150 or heading.casefold() in {"яндекс музыка", "yandex music"}:
        raise HTTPException(422, "Имя артиста недоступно в открытой странице Яндекс Музыки.")
    return heading


def collection_artists(url):
    try:
        parts = urlsplit(url.strip())
    except ValueError as error:
        raise HTTPException(422, "Проверьте ссылку на Яндекс Музыку.") from error
    if parts.scheme != "https" or parts.netloc not in HOSTS:
        raise HTTPException(422, "Вставьте HTTPS-ссылку на Яндекс Музыку.")

    if artist := ARTIST_PATH.fullmatch(parts.path):
        page = public_page(f"https://{parts.netloc}/artist/{artist[1]}")
        return [{"id": artist[1], "name": artist_page_name(page, artist[1])}]

    profile = PROFILE_PATH.fullmatch(parts.path)
    if not profile:
        raise HTTPException(422, "Поддерживаются ссылки на артиста /artist/… и публичную коллекцию /users/…/artists.")
    page = public_page(f"https://{parts.netloc}/users/{profile[1]}/artists")
    if not page.artists:
        raise HTTPException(422, "На открытой странице коллекции нет списка артистов. Попробуйте ссылки на отдельных артистов.")
    return [{"id": artist_id, "name": name} for artist_id, name in page.artists.items()]
