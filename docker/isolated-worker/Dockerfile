ARG BASE_IMAGE
FROM ${BASE_IMAGE}
LABEL io.agenthub.isolated-worker="1"
USER 0:0
WORKDIR /
COPY worker.py /opt/agenthub-isolated-worker.py
ENTRYPOINT ["/usr/bin/python3", "-I", "-u", "/opt/agenthub-isolated-worker.py"]
CMD []
