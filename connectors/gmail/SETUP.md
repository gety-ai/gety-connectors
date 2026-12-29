# Setting up the Gmail connector

[中文](SETUP.zh-CN.md)

The Gmail connector reads your mail through an OAuth client you create in Google
Cloud yourself. Gety does not ship a shared client: everyone creates a Google
Cloud project of their own, and authorization, refresh and tokens stay on your
machine. It takes about 10 minutes.

## Before you start

- **Terms risk.** Google's Workspace AI tools supplemental terms, in effect from
  2027-02-01, may require this kind of use to go through Google's MCP interface
  instead. If your use is found to violate them, your Google Cloud project may
  be restricted or disabled and the connector stops syncing.
- **Stored locally.** Indexed mail, like the content of Gety's other connectors,
  is stored unencrypted in Gety's data directory on this machine.
- **Disconnecting deletes.** Disconnecting the Gmail connector in Gety deletes
  the indexed mail and the sync progress.
- **Revoke any time** on your Google Account's
  [Third-party apps & services](https://myaccount.google.com/connections) page;
  the connector then stops syncing and Gety asks you to authorize again.
- **Read only.** The connector asks only for `gmail.readonly`; it never sends,
  deletes or relabels mail.

## 1. Create a Google Cloud project

1. Open the [Google Cloud console](https://console.cloud.google.com/) signed in
   with the Gmail account to index.
2. Project picker → **New project**, any name (for example `Gety Gmail`), then
   switch to it.

Use one project per connector: revoking one authorization at Google revokes
every client of the same project.

## 2. Enable the Gmail API

**APIs & Services** → **Library**, search for **Gmail API**, click **Enable**.

## 3. Configure the consent screen

Open **Google Auth Platform** and start the configuration:

1. **Branding**: any app name (for example `Gety`); your own address as the
   support and developer contact email.
2. **Audience**: user type **Personal**.
   - If Personal is not offered, choose **External**, then on the Audience page
     click **Publish app** so the status is **In production**.
   - Do not stay in **Testing**: authorizations made in testing expire after 7
     days and the connector stops syncing.
3. **Data access**: **Add or remove scopes**, tick
   `https://www.googleapis.com/auth/gmail.readonly` (filter for
   `gmail.readonly`), save.

## 4. Create a client

**Google Auth Platform** → **Clients** → **Create client**:

- Application type **Desktop app**, any name.
- Copy the **Client ID** and **Client secret** (or download the JSON). Enter the
  secret only in Gety; do not share it.

## 5. Authorize in Gety

1. Install and open the Gmail connector on Gety's connectors page and enter the
   client ID and secret in its authorization section.
2. Click **Authorize**. The browser opens Google's sign-in: pick the account
   from step 1 and allow reading mail.
   - "Google hasn't verified this app" appears because the client is your own
     and was not submitted for review: click **Advanced** → **Go to Gety
     (unsafe)**.
3. Headless getyd: Gety shows an authorization link; open it in a browser on any
   computer, consent, then paste the full address the browser was redirected to
   back into Gety.

Once authorized, the connector shows as connected with your address. The first
sync starts with the newest mail and goes back one year by default. Gmail's
quota allows about 80 messages a minute, so 10,000 messages take about three
hours; the newest mail is searchable first.

## Google Workspace accounts

If authorization says your administrator blocked access, it is a Workspace admin
setting. The administrator needs to:

- Admin console → **Security** → **Access and data control** → **API controls**
  → **Manage third-party app access**, and mark your client ID as **Trusted**
  (or allow access to unconfigured third-party apps);
- make sure Gmail is not a restricted service.

## Troubleshooting

- **Authorization expires after 7 days**: the consent screen is still in
  testing. Publish it as in step 3, then authorize again in Gety.
- **Stop syncing and delete the mail**: disconnect the Gmail connector in Gety;
  revoke at Google as well if the token should stop working immediately.
