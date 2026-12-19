// Reads the test-only mailbox for EMAIL. MODE=code takes the newest code that differs from
// PREVIOUS_CODE; MODE=link takes the newest invitation whose link differs from PREVIOUS_LINK.
// Mail is delivered by a worker, so a value may not have arrived yet: output.ready is "false"
// and the previous output is left alone, so the flow's retry can ask again. Neither the code
// nor the invitation is ever committed.
const res = http.get(MAILBOX_URL);
const mail = json(res.body).data || [];
let found = "";
for (let i = mail.length - 1; i >= 0 && !found; i--) {
  if (mail[i].to !== EMAIL) {
    continue;
  }
  if (MODE === "code" && mail[i].code) {
    found = mail[i].code;
  }
  if (MODE === "link" && mail[i].invitation) {
    found = LINK_BASE + "#" + mail[i].invitation;
  }
}
const previous = MODE === "code" ? PREVIOUS_CODE : PREVIOUS_LINK;
const isFresh = found !== "" && found !== previous;
if (isFresh && MODE === "code") {
  output.code = found;
}
if (isFresh && MODE === "link") {
  output.link = found;
}
output.ready = isFresh ? "true" : "false";
