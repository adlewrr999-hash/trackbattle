"""Read artist links from a publicly shared Yandex Music collection."""

import re
from html.parser import HTMLParser
from urllib.parse import urlsplit

import requests
from fastapi import HTTPException


class ArtistLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.artists = {}
        self.artist = None
        self.label = []

    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        attrs = dict(attrs)
        href = attrs.get("href") or ""
        self.artist = re.fullmatch(r"(?:https://music\.yandex\.(?:ru|com))?/artist/(\d+)/?(?:[?#].*)?", href)
        self.label = []

    def handle_data(self, data):
        if self.artist:
            self.label.append(data)

    def handle_endtag(self, tag):
        if tag != "a" or not self.artist:
            return
        name = " ".join(" ".join(self.label).split())
        if name and len(name) <= 150:
            self.artists.setdefault(self.artist[1], name)
        self.artist = None


def collection_artists(url):
    try:
        parts = urlsplit(url)
        profile = re.fullmatch(r"/users/([\w.@-]{1,100})(?:/artists)?/?", parts.path, re.ASCII)
    except ValueError:
        profile = None
    if not profile or parts.scheme != "https" or parts.netloc not in {"music.yandex.ru", "music.yandex.com"}:
        raise HTTPException(422, "Вставьте ссылку на публичный профиль Яндекс Музыки или раздел «Исполнители».")

    try:
        with requests.get(
            f"https://{parts.netloc}/users/{profile[1]}/artists",
            allow_redirects=False, stream=True, timeout=(4, 8),
        ) as response:
            if response.status_code != 200:
                raise HTTPException(502, "Яндекс Музыка не предоставила открытую страницу исполнителей.")
            content = bytearray()
            for chunk in response.iter_content(chunk_size=16384):
                content.extend(chunk)
                if len(content) > 2_000_000:
                    raise HTTPException(502, "Страница коллекции слишком большая для импорта.")
    except requests.RequestException as error:
        raise HTTPException(503, "Не удалось подключиться к Яндекс Музыке.") from error

    page = ArtistLinks()
    page.feed(content.decode("utf-8", errors="replace"))
    if not page.artists:
        raise HTTPException(422, "В открытой версии страницы нет списка исполнителей. Проверьте публичность коллекции.")
    return [{"id": artist_id, "name": name} for artist_id, name in page.artists.items()]
