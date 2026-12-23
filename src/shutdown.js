// Stops this process without cutting off work: no new connections, streams end
// at once so clients reconnect elsewhere, and open requests finish. Whoever
// sent the signal decides how long to wait.
export function drain(server, events) {
  return () => {
    events.shutdown();
    // Connections left open after their last request would hold it up.
    setInterval(() => server.closeIdleConnections(), 100);
    server.close(() => process.exit(0));
  };
}
