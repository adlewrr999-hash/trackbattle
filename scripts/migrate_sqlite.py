"""Copy an existing TrackBattle SQLite snapshot into its initialized PostgreSQL database."""

import argparse
from contextlib import closing
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from storage import DATABASE_URL, connect, initialize


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    args = parser.parse_args()
    if not DATABASE_URL:
        parser.error('DATABASE_URL is required')
    source_uri = args.snapshot.resolve(strict=True).as_uri() + '?mode=ro'
    initialize()
    with closing(sqlite3.connect(source_uri, uri=True)) as source, connect() as target:
        source.execute('BEGIN')
        target.execute('LOCK TABLE battles,votes IN SHARE ROW EXCLUSIVE MODE')
        counts = {}
        for table, columns, key_columns in (
            ('battles', ('id','owner','state','public'), ('id',)),
            ('votes', ('battle','match','voter','score'), ('battle','match','voter')),
        ):
            fields=','.join(columns)
            placeholders=','.join('?' for _ in columns)
            where=' AND '.join(column+'=?' for column in key_columns)
            counts[table]=0
            for row in source.execute('SELECT '+fields+' FROM '+table + (' ORDER BY rowid' if table=='battles' else '')):
                previous=target.execute('SELECT '+fields+' FROM '+table+' WHERE '+where,row[:len(key_columns)]).fetchone()
                if previous:
                    if tuple(previous[column] for column in columns)!=row:
                        raise SystemExit('Existing PostgreSQL row differs. No rows were copied.')
                    continue
                target.execute('INSERT INTO '+table+'('+fields+') VALUES('+placeholders+')',row)
                counts[table]+=1
    print(f"Copied {counts['battles']} tournaments and {counts['votes']} votes.")


if __name__=='__main__':
    main()
