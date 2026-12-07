"""Coarse artist genres from explicit transient tags. No name-based guessing or training."""

from music_metadata import fold

GROUPS = {
    "Хип-хоп": (
        "hip hop",
        "hip-hop",
        "rap",
        "рэп",
        "хип-хоп",
        "trap",
        "trap rap",
        "drill",
        "cloud rap",
    ),
    "Электронная музыка": (
        "electronic",
        "электроника",
        "techno",
        "house",
        "ambient",
        "trance",
    ),
    "Рок": ("rock", "рок", "punk rock", "alternative rock", "indie rock"),
    "Поп": ("pop", "поп", "synthpop", "indie pop"),
    "R&B": ("r&b", "rhythm and blues", "contemporary r&b"),
    "Джаз": ("jazz", "джаз"),
}
BY_TAG = {fold(tag): parent for parent, tags in GROUPS.items() for tag in tags}


def hints(tags):
    results = {}
    for tag in tags[:50]:
        if not isinstance(tag, str):
            continue
        parent = BY_TAG.get(fold(tag))
        if parent:
            results.setdefault(parent, []).append(tag)
    return [
        {"genre": genre, "tags": values, "source": "MusicBrainz"}
        for genre, values in results.items()
    ]
