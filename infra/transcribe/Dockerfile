# syntax=docker/dockerfile:1
# The optional recording transcriber (profile `transcribe`, ADR-0164): Cohere Transcribe 2.0 Nano (Apache-2.0) on the CPU
# through transcribe.cpp (MIT), with PyAV's FFmpeg to read audio and video. The weights are not in the image: the
# `transcribe-model` one-shot fetches them into a volume, checked against their sha256. Run it only with the hardening of
# compose.yaml (read-only root, no capabilities, internal network, memory limit).
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2
WORKDIR /opt/ocw
COPY requirements.lock ./
RUN pip install --no-cache-dir --disable-pip-version-check --root-user-action=ignore \
      --require-hashes --no-deps --only-binary :all: -r requirements.lock
COPY fetch_model.py server.py worker.py ./
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin transcribe \
 && install -d -o transcribe -g transcribe /models
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER transcribe
CMD ["python", "-I", "/opt/ocw/server.py"]
