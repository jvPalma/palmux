# Spec Delta

## Purpose

Plans installable palmux apps for desktop and Android that pick the home or the external address on their own and keep dictation working on the home network. Specified in v2.0.0, built in a later change.

## ADDED Requirements

### Requirement: Apps exist for desktop and Android
A palmux app SHALL install on Linux, macOS, Windows and Android and show the same client as the browser, including the mobile layer on Android. An iOS app is not part of this requirement.

#### Scenario: Android install
- **WHEN** the owner installs the Android app and adds a server
- **THEN** the app shows palmux with the mobile layer active

### Requirement: A server has a home address and an external address
For each server, the app SHALL store a home address and an external address. On start, on a network change and on a lost connection, it SHALL use the home address if the server there proves its identity within 1.5 seconds, otherwise the external one.

#### Scenario: At home
- **WHEN** the phone is on the home network and the home address answers
- **THEN** the app connects to the home address

#### Scenario: Away
- **WHEN** the home address does not answer within 1.5 seconds
- **THEN** the app connects to the external address, with no prompt

#### Scenario: Leaving home
- **WHEN** the connection on the home address drops because the phone left the Wi-Fi
- **THEN** the app reconnects on the external address and the open tabs come back

#### Scenario: Another service at the home address
- **WHEN** the phone is on another network where a different service answers at the home address
- **THEN** the identity proof fails, the app uses the external address, and that service receives nothing it can use to make its own requests to palmux

### Requirement: Dictation works on the home address
Dictation SHALL work in the app on both addresses, including a plain-http home address, because the app's page origin is secure whatever address the server has.

#### Scenario: Whisper mode at home over http
- **WHEN** the app is connected to `http://192.168.1.10:44040` and the owner starts dictation
- **THEN** recording starts and the transcript is inserted as in the browser over https

### Requirement: Each app device has its own revocable access
An app SHALL authenticate as a device registered once by entering the server secret or scanning a pairing code, proving each request with a key that never leaves the device, and the owner SHALL be able to revoke a device without changing the server secret.

#### Scenario: Revoke a lost phone
- **WHEN** the owner revokes the phone as a device
- **THEN** that phone can no longer connect and every other device keeps working
