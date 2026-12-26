// Playwright starts web servers in separate process groups. Their stdin pipes
// close even if the runner is killed before it can tear those groups down.
process.stdin.once('end', () => process.exit(0))
process.stdin.resume()
