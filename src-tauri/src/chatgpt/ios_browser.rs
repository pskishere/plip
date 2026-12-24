use crate::oauth_common::ios_browser::{self, BrowserExit, OpenError};
use reqwest::Url;

pub struct Browser(ios_browser::Browser);

impl Browser {
    pub fn open(url: &Url) -> Result<Self, &'static str> {
        ios_browser::Browser::open(url)
            .map(Self)
            .map_err(|err| match err {
                OpenError::Busy => "chatgptBusy",
                OpenError::Unavailable => "chatgptUnavailable",
            })
    }

    pub async fn wait_for_exit(&mut self) -> &'static str {
        match self.0.wait_for_exit().await {
            BrowserExit::Dismissed => "chatgptCancelled",
            BrowserExit::Unavailable => "chatgptUnavailable",
        }
    }
}
