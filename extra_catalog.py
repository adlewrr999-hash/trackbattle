"""Public and opt-in music discovery adapters."""

import os
import re
import time
from urllib.parse import urlsplit
from functools import lru_cache

import requests
from fastapi import HTTPException


PROVIDERS = {'apple': 'Apple Music', 'spotify': 'Spotify', 'youtube': 'YouTube', 'vk': 'VK Музыка', 'soundcloud': 'SoundCloud'}


def configured(provider):
    if provider == "spotify":
        return False  # Catalog use in tournaments requires separate written approval.
    keys = {'youtube': ('YOUTUBE_API_KEY',), 'vk': ('VK_MUSIC_TOKEN',),
            'soundcloud': ('SOUNDCLOUD_CLIENT_ID', 'SOUNDCLOUD_CLIENT_SECRET')}
    return all(os.getenv(key) for key in keys.get(provider, ()))


def json_request(url, **kwargs):
    try:
        response = requests.request(kwargs.pop('method', 'GET'), url, timeout=(3, 10), **kwargs)
        response.raise_for_status()
        return response.json()
    except requests.HTTPError as error:
        status = error.response.status_code
        raise HTTPException(503, f'Источник ответил HTTP {status}.', headers={
            'Retry-After': error.response.headers.get('Retry-After', '15')
        } if status == 429 else None) from error
    except (requests.RequestException, ValueError) as error:
        raise HTTPException(503, 'Источник временно недоступен.') from error


@lru_cache(maxsize=2)
def spotify_token(client_id, secret, window):
    return json_request('https://accounts.spotify.com/api/token', method='POST',
                        auth=(client_id, secret), data={'grant_type': 'client_credentials'})['access_token']


def spotify(path, params):
    token = spotify_token(os.environ['SPOTIFY_CLIENT_ID'], os.environ['SPOTIFY_CLIENT_SECRET'], int(time.time() // 1500))
    return json_request('https://api.spotify.com/v1/' + path,
                        params=params, headers={'Authorization': 'Bearer ' + token})


def youtube(q, kind):
    return json_request('https://www.googleapis.com/youtube/v3/search', params={
        'key': os.environ['YOUTUBE_API_KEY'], 'part': 'snippet', 'type': kind, 'q': q,
        'maxResults': 25, **({'videoEmbeddable': 'true', 'videoCategoryId': '10'} if kind == 'video' else {}),
    }).get('items', [])


def vk(q):
    data = json_request('https://api.vk.com/method/audio.search', params={
        'q': q, 'count': 100, 'v': '5.199', 'access_token': os.environ['VK_MUSIC_TOKEN'],
    })
    if 'error' in data:
        raise HTTPException(503, 'VK не предоставил доступ к audio.search.')
    return data.get('response', {}).get('items', [])


@lru_cache(maxsize=2)
def soundcloud_token(client_id, secret, window):
    data = json_request('https://secure.soundcloud.com/oauth/token', method='POST',
                        auth=(client_id, secret), data={'grant_type': 'client_credentials'},
                        allow_redirects=False)
    if not data.get('access_token'):
        raise HTTPException(503, 'SoundCloud не выдал токен.')
    return data['access_token']


def soundcloud(path, params):
    token = soundcloud_token(os.environ['SOUNDCLOUD_CLIENT_ID'], os.environ['SOUNDCLOUD_CLIENT_SECRET'],
                             int(time.time() // 1500))
    return json_request('https://api.soundcloud.com/' + path, params=params,
                        headers={'Authorization': 'OAuth ' + token}, allow_redirects=False)


def soundcloud_url(row):
    url = row.get('permalink_url') or ''
    try:
        parts = urlsplit(url)
        if parts.scheme == 'https' and parts.netloc in {'soundcloud.com', 'www.soundcloud.com'}:
            if len(parts.path.strip('/').split('/')) == 2 and row.get('embeddable_by') != 'none':
                return url
    except ValueError:
        pass
    return ''


def soundcloud_matches(artist, title):
    def normalize(value):
        return re.sub(r'[^\w]+', ' ', value.casefold()).strip()

    credit = normalize(artist)
    names = {normalize(title), normalize(artist + ' ' + title)}
    rows = soundcloud('tracks', {'q': artist + ' ' + title, 'limit': 25, 'linked_partitioning': 'true'})
    urls = []
    for row in rows.get('collection', []):
        user = row.get('user') or {}
        metadata = row.get('publisher_metadata') or {}
        credits = [user.get('username') or '', metadata.get('artist') or '']
        if credit and credit in map(normalize, credits) and normalize(row.get('title') or '') in names:
            url = soundcloud_url(row)
            if url and url not in urls:
                urls.append(url)
    return urls


def search(provider, q):
    photos = {}
    profile_links = {}
    if provider == 'apple':
        rows = json_request('https://itunes.apple.com/search', params={
            'term': q, 'entity': 'musicArtist', 'limit': 25,
        }).get('results', [])
        entries = [(str(row['artistId']), row['artistName']) for row in rows if row.get('artistId')]
        profile_links = {str(row['artistId']): {'appleUrl': row['artistLinkUrl']} for row in rows if row.get('artistId') and row.get('artistLinkUrl')}
    elif provider == 'spotify':
        rows = spotify('search', {'q': q, 'type': 'artist', 'limit': 10}).get('artists', {}).get('items', [])
        entries = [(row['id'], row['name']) for row in rows]
        photos = {row['id']: row['images'][0]['url'] for row in rows if row.get('images')}
    elif provider == 'youtube':
        rows = youtube(q + ' official artist', 'channel')
        entries = [(row['id']['channelId'], row['snippet']['title'].removesuffix(' - Topic')) for row in rows]
    elif provider == 'soundcloud':
        rows = soundcloud('users', {'q': q, 'limit': 25, 'linked_partitioning': 'true'})
        profiles = {row.get('urn') or str(row['id']): row for row in rows.get('collection', [])
                    if row.get('username') and (row.get('urn') or row.get('id'))}
        entries = [(key, row['username']) for key, row in profiles.items()]
        photos = {key: row['avatar_url'] for key, row in profiles.items() if row.get('avatar_url')}
        profile_links = {key: {'soundcloudUrl': row['permalink_url']} for key, row in profiles.items() if row.get('permalink_url')}
    else:
        entries = [(q, row['artist']) for row in vk(q) if row.get('artist', '').casefold() == q.casefold()]
    return [{'id': f'{provider}-{key}', 'name': name, 'source': PROVIDERS[provider]}
            | ({'photo': photos[key]} if key in photos else {}) | profile_links.get(key, {}) for key, name in dict(entries).items()]


def video_link(row):
    key = row.get('id', {}).get('videoId', '')
    return 'https://www.youtube.com/watch?v=' + key if re.fullmatch(r'[\w-]{11}', key, re.ASCII) else ''


def matching_videos(artist, title):
    def normalized(value):
        return re.sub(r'[^\w]+', ' ', value.casefold()).strip()
    artist = normalized(artist)
    title = normalized(title)
    if not artist or not title:
        return []
    matches = []
    for row in youtube(artist + ' ' + title, 'video'):
        snippet = row['snippet']
        label = normalized(snippet['title'])
        channel = normalized(snippet.get('channelTitle', ''))
        url = video_link(row)
        if url and title in label and (artist in label or artist in channel):
            official = artist in channel or 'official audio' in label
            alternate = any(term in label and term not in title for term in ('cover', 'karaoke', 'reaction', 'slowed', 'sped up', 'live', 'remix'))
            if not alternate:
                matches.append((official, url))
    return [url for _, url in sorted(matches, key=lambda match: match[0], reverse=True)]


def tracks(provider, key, artist, offset):
    owner = f'{provider}-{key}'

    def entry(identifier, title, credit, **fields):
        return {'id': f'{provider}-track-{identifier}', 'title': title, 'artist': credit,
                'artistIds': [owner], 'sourceArtists': [owner], 'category': 'other',
                'date': '', 'source': PROVIDERS[provider], **fields}

    if provider == 'soundcloud':
        data = soundcloud('users/' + key + '/tracks', {
            'limit': 50, 'offset': offset, 'linked_partitioning': 'true',
        })
        rows = data.get('collection', [])
        items = []
        for row in rows:
            url = soundcloud_url(row)
            identifier = row.get('urn') or row.get('id')
            if not url or not identifier or not row.get('title'):
                continue
            items.append(entry(identifier, row['title'], artist, url=url, length=row.get('duration'),
                               date=(row.get('release_date') or '')[:10]))
        return {'tracks': items, 'nextOffset': offset + len(rows) if data.get('next_href') and rows else None,
                'total': len(items)}
    if provider == 'apple':
        rows = json_request('https://itunes.apple.com/lookup', params={
            'id': key, 'entity': 'song', 'limit': 200, 'sort': 'recent',
        }).get('results', [])
        items = [entry(row['trackId'], row['trackName'], row['artistName'],
                       date=row.get('releaseDate', '')[:10], album=row.get('collectionName', ''),
                       length=row.get('trackTimeMillis'), coverUrl=row.get('artworkUrl100', ''),
                       url=row.get('trackViewUrl', ''))
                 for row in rows if row.get('kind') == 'song' and str(row.get('artistId')) == key]
        return {'tracks': items, 'total': len(items), 'limited': len(rows) >= 200}
    if provider == 'spotify':
        params = {'q': 'artist:' + artist, 'type': 'track', 'limit': 10, 'offset': offset}
        data = spotify('search', params).get('tracks', {})
        rows = data.get('items', [])
        items = [entry(row['id'], row['name'], ', '.join(a['name'] for a in row['artists']),
                       date=row.get('album', {}).get('release_date', ''), length=row.get('duration_ms'),
                       isrcs=[row['external_ids']['isrc']] if row.get('external_ids', {}).get('isrc') else [],
                       isCollaboration=len(row['artists']) > 1, url='https://open.spotify.com/track/' + row['id'])
                 for row in rows if any(a['id'] == key for a in row['artists'])]
        return {'tracks': items, 'nextOffset': offset + len(rows) if data.get('next') and rows else None,
                'total': data.get('total', 0)}
    if provider == 'youtube':
        rows = youtube(artist + ' official audio', 'video')
        items = []
        for row in rows:
            snippet = row['snippet']
            channel = snippet.get('channelTitle', '')
            title = snippet['title']
            topic = channel.casefold() == (artist + ' - Topic').casefold()
            parts = re.split(r'\s+[-–—]\s+', title, maxsplit=1)
            url = video_link(row)
            if not url or (not topic and (len(parts) != 2 or parts[0].casefold() != artist.casefold())):
                continue
            title = parts[1] if not topic else title
            title = re.sub(r'\s*(?:\(official (?:music video|audio)\)|\[official (?:music video|audio)\])\s*$', '', title, flags=re.I)
            items.append(entry(row['id']['videoId'], title, artist, url=url))
        return {'tracks': items, 'total': len(items), 'limited': True}
    rows = vk(artist)
    items = [entry(f"{row['owner_id']}_{row['id']}", row['title'], row['artist'],
                   length=1000 * (row.get('duration') or 0))
             for row in rows if row.get('artist', '').casefold() == artist.casefold()]
    return {'tracks': items, 'total': len(items), 'limited': len(rows) >= 100}
