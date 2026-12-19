/**
 * Sends DriveScope's email codes from the Gmail account that owns this script.
 * Free, no domain needed. Setup: README.md in the same folder.
 *
 * Only the server may use it: every request carries the secret created by
 * setup(). Addresses and codes are never logged.
 */

/** Run once by hand: asks for permission and shows the secret to copy. */
function setup() {
  var properties = PropertiesService.getScriptProperties();
  var secret = properties.getProperty("SECRET");
  if (!secret) {
    secret = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "");
    properties.setProperty("SECRET", secret);
  }
  console.log("EMAIL_API_KEY = " + secret);
  console.log("Messages left today: " + MailApp.getRemainingDailyQuota());
}

/** Opening the web app's address in a browser shows that it is reachable. */
function doGet() {
  return answer(null);
}

function doPost(event) {
  var request;
  try {
    request = JSON.parse(event.postData.contents);
  } catch (_error) {
    return answer("invalid");
  }

  var secret = PropertiesService.getScriptProperties().getProperty("SECRET");
  if (!secret || !request || request.secret !== secret) return answer("refused");

  // One address only: a comma would add more recipients.
  if (
    typeof request.to !== "string" ||
    !/^[^\s,;<>"]+@[^\s,;<>"]+$/.test(request.to) ||
    !request.id || !request.subject || !request.text
  ) return answer("invalid");

  // The server repeats a request when an answer is lost. Send it only once.
  var cache = CacheService.getScriptCache();
  var key = "sent:" + request.id;
  if (cache.get(key)) return answer(null);
  if (MailApp.getRemainingDailyQuota() < 1) return answer("quota");

  cache.put(key, "1", 3600);
  try {
    MailApp.sendEmail({
      to: request.to,
      subject: String(request.subject),
      body: String(request.text),
      htmlBody: String(request.html || ""),
      name: String(request.name || "DriveScope"),
    });
  } catch (_error) {
    cache.remove(key);
    return answer("failed");
  }
  return answer(null);
}

function answer(error) {
  return ContentService
    .createTextOutput(JSON.stringify(error ? { ok: false, error: error } : { ok: true }))
    .setMimeType(ContentService.MimeType.JSON);
}
