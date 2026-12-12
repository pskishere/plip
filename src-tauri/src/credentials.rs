// The keys the app keeps on the device: the keychain entries of the models
// and the reading history that the cloud sync carries between devices.
#[cfg(any(
    target_os = "windows",
    target_os = "linux",
    target_os = "macos",
    target_os = "ios",
    target_os = "android",
))]
pub(crate) mod local;

#[cfg(target_os = "android")]
pub(crate) mod android_google;

#[cfg(target_os = "ios")]
pub(crate) mod ios_google;
