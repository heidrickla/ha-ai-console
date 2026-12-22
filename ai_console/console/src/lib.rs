//! The AI Console add-on: feeds pushed from the workstation and pulled from the router and the model
//! proxy, one page.

pub mod app;
pub mod cliproxy;
pub mod clock;
pub mod harness;
mod management;
pub mod options;
mod oracle;
pub mod page;
mod procedure;
pub mod pull;
pub mod reviews;
pub mod server;
pub mod setup;
#[cfg(test)]
mod test_upstream;
pub mod upstream;
pub mod validate;
