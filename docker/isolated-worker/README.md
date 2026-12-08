# Isolated Custom workspace worker

This Linux worker uses Python 3 and a POSIX shell from a trusted local base image. The base must provide Python 3 at `/usr/bin/python3`. The image supplies only the trusted worker entry point. Its runtime environment uses one local Docker engine with cgroup v2, no network, private PID and IPC namespaces, a read-only root filesystem, and two bounded tmpfs mounts. The controller verifies these constraints within the container before staging source files. The worker container has a one-hour lifetime ceiling.

Build from a base already available on the trusted local engine. This example uses the cached image that served the local Colima test.

```sh
docker --context colima build --network none --pull=false \
  --build-arg BASE_IMAGE=agenthub/tracetrial:e1-e3-3aba92a \
  --tag agenthub/isolated-worker:v2 docker/isolated-worker
export AGENTHUB_ISOLATED_WORKER_IMAGE="$(docker --context colima image inspect \
  --format '{{.Id}}' agenthub/isolated-worker:v2)"
```

Start AgentHub with this environment. The worker runtime uses the immutable local image ID and never pulls an image. On macOS the default socket is `~/.colima/default/docker.sock`. On Linux it is `/var/run/docker.sock`. Set `AGENTHUB_ISOLATED_DOCKER_SOCKET` to an absolute local Unix socket path when the trusted Docker installation uses a different socket.

Version 2 requires a rebuilt worker image. When the shared 10,000-character Bash preview is truncated, `outputFiles` reports separate raw stdout and stderr files for follow-up Bash calls. A command can retain the first 4 MiB per stream. A worker retains up to 16 command records and 8 MiB across those records. Both files are read-only to the task and live in the worker's bounded scratch mount until the worker closes. Check the per-stream `complete`, `retainedBytes` and `observedBytes` before interpreting a page. Quota exhaustion or insufficient scratch storage produces an explicit unavailable receipt. No scratch files are included when sealing the project.

Run the credential-free local integration tests against the same image.

```sh
env -u OPENAI_API_KEY AGENTHUB_ISOLATED_WORKER_DOCKER_TEST=1 \
  pnpm exec vitest run src/server/isolated-worker.test.ts
```
