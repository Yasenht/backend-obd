# Free email sender (no domain, no card)

DriveScope sends six-digit codes when someone registers or forgets a password. This folder holds a small script that sends them from a Gmail account. It costs nothing and needs no domain.

**For:** the project owner. Allow about 10 minutes. No programming is needed.

## What you need

A **new Gmail account only for the app**, for example `drivescope.app@gmail.com`. Do not use your personal account:

- People who receive a code see this address as the sender.
- Every code stays in its "Sent" folder.
- If Google ever blocks it, your own mail is not affected.

Turn on 2-Step Verification for it. Whoever controls this account can read the codes.

## Set up the script

1. Sign in to the new account and open <https://script.google.com>. Choose **New project**.
2. Delete what is in the editor. Paste all of [`Code.gs`](Code.gs) and save.
3. Choose the function **setup** at the top and press **Run**. Google asks for permission to send email as you. Because you wrote the script yourself, Google shows a warning that the app is not verified. Choose **Advanced**, continue, and allow it.
4. The log at the bottom now shows `EMAIL_API_KEY = …`. This is the secret. Copy it.
5. Choose **Deploy → New deployment**, type **Web app**, and set:

   | Field | Value |
   |---|---|
   | Execute as | **Me** |
   | Who has access | **Anyone** |

   "Anyone" lets your server reach the script. Without the secret the script refuses every request.
6. Copy the **web app URL**. It ends with `/exec`.

## Set up the server

Add these in the settings of your host (on Render: **Environment**). **Never put them in a chat, an email, the app or the repository.**

| Name | Value |
|---|---|
| `EMAIL_PROVIDER` | `google_script` |
| `EMAIL_SCRIPT_URL` | The address from step 6 |
| `EMAIL_API_KEY` | The secret from step 4 |
| `EMAIL_DAILY_LIMIT` | `90` |

Restart the server. If the line `No email sender is configured` is still in its log, one of the values is missing or wrong.

## Try it

Register in the app with your own address. The code should arrive within a minute. Try one address at another provider too, and look in the spam folder.

## Limits

| | |
|---|---|
| Messages | Google allows **100 recipients a day** for a free account. The server stops at 90 |
| What counts | Registration, a repeated code, password recovery, and the "password changed" notice |
| When it is used up | No code is sent until the next day. Signing in still works |
| Fleet members | The fleet owner creates their access, so they need **no** email |
| Guarantee | None. Google may change the limit or block an account that sends too much |

If 90 a day is not enough, a free Brevo account can take over when the script fails. Set `EMAIL_FALLBACK_API_KEY` and `EMAIL_FROM` as well. Without a domain, Brevo replaces your sender with one of its own shared addresses, so its messages land in spam more easily.

## If something is wrong

| Server log | Meaning |
|---|---|
| `email.not_configured` | A value is missing, or the URL is not a Google `/exec` address |
| `email.failed`, status `403` | The secret is wrong, or the script refused the message |
| `email.failed`, status `429` | The day's free messages are used up |
| `email.failed`, status `200`, `401` or `404` | Google answered with a page instead of the script. Usually "Who has access" is not **Anyone**, or permission was not given in step 3 |
| `email.daily_limit` | The server's own limit of 90 was reached |

**To change the secret:** in the script, open **Project Settings → Script properties**, delete `SECRET`, run **setup** again, and put the new value on the server.

**After changing the code:** choose **Deploy → Manage deployments → Edit → New version**. The URL stays the same.
