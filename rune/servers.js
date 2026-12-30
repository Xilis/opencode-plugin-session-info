// Desktop can list a disabled local server or an unreachable address as ready.
// A managed server being checked reports healthy: false until its probe returns.
function readiness(servers, source) {
  if (!source?.key || source.state !== "ready") return
  const endpoint = servers.Endpoint(source.key)
  if (!endpoint || (endpoint.key && endpoint.key !== source.key)) return
  const health = servers.Health(source.key)
  if (health?.incompatible || (health?.healthy === false && !health.checking)) return
  return { url: endpoint.url, checking: !!health?.checking }
}

function connection(servers, key) {
  return readiness(servers, servers.List().find(item => item.key === key))
}

module.exports = { readiness, connection }
