// Stops this process without cutting off work: no new connections, streams end
// at once so clients reconnect elsewhere, and open requests finish. Whoever
// sent the signal decides how long to wait.
export function drain(server, events, atproto) {
  let closed = false;
  // A caller can hang up while its account's token is being refreshed, and
  // ending a stream does the same. The old token is spent by then, so exiting
  // before the new one is saved would disconnect that account.
  const finish = () => {
    if (closed && !atproto.saving()) process.exit(0);
  };
  return () => {
    events.shutdown();
    setInterval(() => {
      // Connections left open after their last request would hold it up.
      server.closeIdleConnections();
      finish();
    }, 100);
    server.close(() => {
      closed = true;
      finish();
    });
  };
}
