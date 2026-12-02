FROM python:3.12-slim

WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --create-home --uid 10001 trackbattle \
    && mkdir /data \
    && chown trackbattle:trackbattle /data
COPY --chmod=0644 catalog.py genius_catalog.py yandex_music.py server.py ./
COPY static ./static
RUN chmod -R a+rX ./static
USER trackbattle
ENV TRACKBATTLE_DB=/data/trackbattle.sqlite3
EXPOSE 8000
CMD ["sh", "-c", "exec python -m uvicorn server:app --host 0.0.0.0 --port \"${PORT:-8000}\""]
