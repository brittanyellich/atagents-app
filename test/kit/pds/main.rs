// A test binary that only serves: vlPDS's own test server with Spaces on.
#![allow(dead_code, unused_imports)]
macro_rules! suite_only {
    ($($item:item)*) => { $($item)* };
}
mod common;
mod oauth;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn serve() {
    let pds = common::TestServer::spawn_lone(|config| {
        config.spaces = true;
        config.plc_url = "http://127.0.0.1:1".into();
    })
    .await;
    println!("ATAGENTS_PDS_READY {}", pds.url);
    std::future::pending::<()>().await;
}
