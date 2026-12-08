# Isolated Custom workspace worker

This Linux worker uses Python 3 and a POSIX shell from a trusted local base image. The base must provide Python 3 at `/usr/bin/python3`. The image supplies only the trusted worker entry point. Its runtime environment uses one local Docker engine with cgroup v2, no network, private PID and IPC namespaces, a read-only root filesystem, and two bounded tmpfs mounts. The controller verifies these constraints within the container before staging source files. The worker container has a one-hour lifetime ceiling.

Build from a base already available on the trusted local engine. This example uses the cached image that served the local Colima test.

```sh
docker --context colima build --network none --pull=false \
  --build-arg BASE_IMAGE=agenthub/tracetrial:e1-e3-3aba92a \
  --tag agenthub/isolated-worker:v1 docker/isolated-worker
export AGENTHUB_ISOLATED_WORKER_IMAGE="$(docker --context colima image inspect \
  --format '{{.Id}}' agenthub/isolated-worker:v1)"
```

Start AgentHub with this environment. The worker runtime uses the immutable local image ID and never pulls an image. On macOS the default socket is `~/.colima/default/docker.sock`. On Linux it is `/var/run/docker.sock`. Set `AGENTHUB_ISOLATED_DOCKER_SOCKET` to an absolute local Unix socket path when the trusted Docker installation uses a different socket.

Run the credential-free local integration tests against the same image.

```sh
env -u OPENAI_API_KEY AGENTHUB_ISOLATED_WORKER_DOCKER_TEST=1 \
  pnpm exec vitest run src/server/isolated-worker.test.ts
```
