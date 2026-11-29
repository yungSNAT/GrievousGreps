import assert from "node:assert/strict";
import { test } from "node:test";
import { routeEdges, routeIds, withGraph } from "./deploy-routes-fixtures.js";

test("a module-qualified FastAPI subapp serves its routes under the mount prefix", async () => {
  await withGraph({
    "app.py": `import fastapi as web

app = web.FastAPI()
status = web.FastAPI()

@status.get(path="/ready")
def ready():
    return "ready"

app.mount("/status", status)
`,
  }, (graph) => {
    assert.deepEqual(routeIds(graph), ["app.py#route:GET /status/ready"]);
    assert.deepEqual(routeEdges(graph), ["app.py#route:GET /status/ready -> app.py#ready"]);
  });
});

test("a package-level Go mux resolves wrapped handler functions and literal patterns", async () => {
  await withGraph({
    "main.go": `package main

import server "net/http"

var mux = server.NewServeMux()

func read(w server.ResponseWriter, r *server.Request) {}

func main() {
    mux.Handle("GET /read", server.HandlerFunc(read))
    runtimePattern := "/dynamic"
    mux.HandleFunc(runtimePattern, read)
    server.ListenAndServe(":8080", mux)
}
`,
  }, (graph) => {
    assert.deepEqual(routeIds(graph), ["main.go#route:GET /read"]);
    assert.deepEqual(routeEdges(graph), ["main.go#route:GET /read -> main.go#read"]);
  });
});
