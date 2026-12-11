FROM python:3.12-slim
WORKDIR /srv
COPY requirements.txt .
# faster-whisper (ถอดเสียงในเครื่อง) ติดตั้งเพิ่มได้ด้วย: --build-arg WHISPER=1
ARG WHISPER=0
RUN pip install --no-cache-dir -r requirements.txt && \
    if [ "$WHISPER" = "1" ]; then pip install --no-cache-dir faster-whisper; fi
COPY app app
ENV DATA_DIR=/data
VOLUME /data
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
