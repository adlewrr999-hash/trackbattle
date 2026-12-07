"""Private PostgreSQL storage, with SQLite for standalone guest installations."""

from contextlib import contextmanager, closing
from pathlib import Path
import secrets
import os
import sqlite3

DATABASE_URL = os.getenv('DATABASE_URL', '').strip()
ROOT = Path(__file__).parent
DB = Path(os.environ.get('TRACKBATTLE_DB', str(ROOT / 'trackbattle.sqlite3')))


class PostgresConnection:
    def __init__(self, connection):
        self.connection = connection

    def executemany(self, query, rows):
        with self.connection.cursor() as cursor:
            cursor.executemany(query.replace('?', '%s'),rows)

    def execute(self, query, values=()):
        return self.connection.execute(query.replace('?', '%s'), values)


@contextmanager
def connect():
    if DATABASE_URL:
        import psycopg
        from psycopg.rows import dict_row
        with psycopg.connect(DATABASE_URL, row_factory=dict_row, connect_timeout=8, prepare_threshold=None) as connection:
            connection.execute('SET LOCAL search_path TO trackbattle_private')
            yield PostgresConnection(connection)
    else:
        DB.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(DB, timeout=15)) as connection, connection:
            connection.row_factory = sqlite3.Row
            yield connection


def initialize():
    if DATABASE_URL:
        import psycopg
        with psycopg.connect(DATABASE_URL, connect_timeout=8, prepare_threshold=None) as connection:
            for path in sorted((ROOT / 'migrations').glob('*.sql')):
                connection.execute(path.read_text(encoding='utf-8'))
            connection.execute('INSERT INTO trackbattle_private.auth_signing_key VALUES (true,%s) '
                               'ON CONFLICT DO NOTHING', (secrets.token_bytes(32),))
        return
    with connect() as connection:
        connection.execute('CREATE TABLE IF NOT EXISTS battles(id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, public INTEGER NOT NULL)')
        connection.execute('CREATE TABLE IF NOT EXISTS votes(battle TEXT, match TEXT, voter TEXT, score INTEGER, PRIMARY KEY(battle,match,voter))')
        for path in sorted((ROOT/'migrations').glob('*.sql')):
            if path.name[:3] >= '003':
                connection.executescript(path.read_text().replace('SET search_path TO trackbattle_private;', ''))
