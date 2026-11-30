//! A service the console calls with a credential from its options: the model proxy and
//! forge-review. A refused credential stops every call to that service until the add-on restarts,
//! so a wrong value never counts toward a ban; the credential goes only into its header.
//! The proxy, which locks a key out, takes one call at a time on its wire; forge-review, which
//! has no lockout, takes a few calls at once from a budget per caller that refuses the next at
//! once, so the page's calls never starve the pull or the pull the page.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};

use serde_json::{Value, json};

use crate::app::lock;
use crate::options::Secret;

pub struct Upstream {
    url: String,
    key: Secret,
    /// The option names and the service's name, for the reasons the pages show.
    url_option: &'static str,
    key_option: &'static str,
    noun: &'static str,
    stopped: Mutex<Option<String>>,
    wire: Mutex<()>,
    /// Calls in flight, by caller.
    in_flight: [AtomicUsize; 2],
}

/// Who makes a call: the page through the console's routes, or the console's own pull. Each has
/// its own budget.
#[derive(Clone, Copy)]
pub(crate) enum Caller {
    Page = 0,
    Pull = 1,
}

/// A call in flight; dropping it frees its place in the budget.
pub(crate) struct CallSlot<'a>(&'a AtomicUsize);

impl Drop for CallSlot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Upstream {
    pub fn new(
        noun: &'static str,
        (url_option, url): (&'static str, String),
        (key_option, key): (&'static str, Secret),
    ) -> Upstream {
        Upstream {
            url,
            key,
            url_option,
            key_option,
            noun,
            stopped: Mutex::new(None),
            wire: Mutex::new(()),
            in_flight: [AtomicUsize::new(0), AtomicUsize::new(0)],
        }
    }

    /// The base URL with no trailing slash; empty turns the service's pages off.
    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn key(&self) -> &Secret {
        &self.key
    }

    pub fn stopped(&self) -> Option<String> {
        lock(&self.stopped).clone()
    }

    pub fn stop(&self, why: &str) {
        *lock(&self.stopped) = Some(why.to_string());
    }

    /// One call at a time, so the next one checks the refusal latch after the prior one finished.
    pub(crate) fn wire(&self) -> MutexGuard<'_, ()> {
        lock(&self.wire)
    }

    /// A place among the caller's `max` calls in flight, or None at once when every one is taken.
    pub(crate) fn try_call(&self, caller: Caller, max: usize) -> Option<CallSlot<'_>> {
        let in_flight = &self.in_flight[caller as usize];
        in_flight
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                (n < max).then_some(n + 1)
            })
            .ok()
            .map(|_| CallSlot(in_flight))
    }

    /// The credential option left empty while the service is on: a setting not made, which keeps
    /// every call from being sent. It is the feeds' unconfigured state, never their error.
    pub fn unset(&self) -> Option<&'static str> {
        (!self.url.is_empty() && self.key.is_empty()).then_some(self.key_option)
    }

    /// Why no call may be sent now: unset, no credential, or stopped by a refusal.
    pub fn blocked(&self) -> Option<String> {
        if self.url.is_empty() {
            Some(format!("{} is not set", self.url_option))
        } else if self.key.is_empty() {
            Some(format!(
                "{} is not set, so {} is not called",
                self.key_option, self.noun
            ))
        } else {
            self.stopped()
        }
    }

    /// What `/api/feeds` says about the service; never the credential.
    pub fn status(&self) -> Value {
        json!({
            "configured": !self.url.is_empty(),
            "key_set": !self.key.is_empty(),
            "stopped": self.stopped(),
        })
    }
}
