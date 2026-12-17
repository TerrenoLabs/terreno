import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {ConsentForm} from "./models/consentForm";
import type {ConsentFormDefinition} from "./syncConsents";
import {syncConsents} from "./syncConsents";
import {setupDb} from "./tests/testHelper";

const baseDef: ConsentFormDefinition = {
  content: {en: "# Terms\nPlease agree."},
  order: 1,
  required: true,
  title: "Terms of Service",
  type: "terms",
};

describe("syncConsents", () => {
  beforeEach(async () => {
    await setupDb();
    await ConsentForm.deleteMany({});
  });

  afterEach(async () => {
    await ConsentForm.deleteMany({});
  });

  it("creates a new consent form when none exists", async () => {
    const result = await syncConsents({terms: baseDef});

    expect(result.created).toEqual(["terms"]);
    expect(result.updated).toHaveLength(0);
    expect(result.unchanged).toHaveLength(0);

    const forms = await ConsentForm.find({slug: "terms"});
    expect(forms).toHaveLength(1);
    expect(forms[0].active).toBe(true);
    expect(forms[0].version).toBe(1);
    expect(forms[0].title).toBe("Terms of Service");
  });

  it("leaves unchanged forms alone", async () => {
    await syncConsents({terms: baseDef});
    const result = await syncConsents({terms: baseDef});

    expect(result.unchanged).toEqual(["terms"]);
    expect(result.created).toHaveLength(0);
    expect(result.updated).toHaveLength(0);

    const forms = await ConsentForm.find({slug: "terms"});
    expect(forms).toHaveLength(1);
    expect(forms[0].version).toBe(1);
  });

  it("publishes a new version when content changes", async () => {
    await syncConsents({terms: baseDef});

    const updated = {...baseDef, content: {en: "# Updated Terms\nNew content."}};
    const result = await syncConsents({terms: updated});

    expect(result.updated).toEqual(["terms"]);

    const forms = await ConsentForm.find({slug: "terms"}).sort({version: 1});
    expect(forms).toHaveLength(2);
    expect(forms[0].active).toBe(false);
    expect(forms[0].version).toBe(1);
    expect(forms[1].active).toBe(true);
    expect(forms[1].version).toBe(2);
  });

  it("publishes a new version when title changes", async () => {
    await syncConsents({terms: baseDef});

    const updated = {...baseDef, title: "Updated Terms"};
    const result = await syncConsents({terms: updated});

    expect(result.updated).toEqual(["terms"]);

    const active = await ConsentForm.findOne({active: true, slug: "terms"});
    expect(active?.version).toBe(2);
    expect(active?.title).toBe("Updated Terms");
  });

  it("deactivates removed forms when deactivateRemoved is true", async () => {
    await syncConsents({privacy: {...baseDef, title: "Privacy", type: "privacy"}, terms: baseDef});

    const result = await syncConsents({terms: baseDef}, {deactivateRemoved: true});

    expect(result.deactivated).toEqual(["privacy"]);
    expect(result.unchanged).toEqual(["terms"]);

    const privacy = await ConsentForm.findOne({slug: "privacy"});
    expect(privacy?.active).toBe(false);
  });

  it("does not deactivate removed forms by default", async () => {
    await syncConsents({privacy: {...baseDef, title: "Privacy", type: "privacy"}, terms: baseDef});

    const result = await syncConsents({terms: baseDef});

    expect(result.deactivated).toHaveLength(0);
    const privacy = await ConsentForm.findOne({slug: "privacy"});
    expect(privacy?.active).toBe(true);
  });

  it("does not write to the database in dry run mode", async () => {
    const result = await syncConsents({terms: baseDef}, {dryRun: true});

    expect(result.created).toEqual(["terms"]);
    const forms = await ConsentForm.find({slug: "terms"});
    expect(forms).toHaveLength(0);
  });

  it("handles multiple forms in a single sync", async () => {
    const result = await syncConsents({
      privacy: {...baseDef, order: 2, title: "Privacy Policy", type: "privacy"},
      terms: baseDef,
    });

    expect(result.created.sort()).toEqual(["privacy", "terms"]);

    const forms = await ConsentForm.find({}).sort({order: 1});
    expect(forms).toHaveLength(2);
    expect(forms[0].slug).toBe("terms");
    expect(forms[1].slug).toBe("privacy");
  });

  it("publishes new version when type changes", async () => {
    await syncConsents({terms: baseDef});
    const updated: ConsentFormDefinition = {...baseDef, type: "privacy"};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when order changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, order: 99};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when required changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, required: false};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when requireScrollToBottom changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, requireScrollToBottom: true};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when captureSignature changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, captureSignature: true};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when agreeButtonText changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, agreeButtonText: "Consent"};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when allowDecline changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, allowDecline: true};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when declineButtonText changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, allowDecline: true, declineButtonText: "No Thanks"};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when defaultLocale changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, defaultLocale: "es"};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when content locale count changes", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, content: {en: baseDef.content.en, es: "# Términos"}};
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when checkbox count changes", async () => {
    await syncConsents({
      terms: {
        ...baseDef,
        checkboxes: [{label: "Agree", required: true}],
      },
    });
    const updated = {
      ...baseDef,
      checkboxes: [
        {label: "Agree", required: true},
        {label: "Also agree", required: false},
      ],
    };
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when checkbox label changes", async () => {
    await syncConsents({
      terms: {
        ...baseDef,
        checkboxes: [{label: "Agree", required: true}],
      },
    });
    const updated = {
      ...baseDef,
      checkboxes: [{label: "I Agree", required: true}],
    };
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("publishes new version when checkbox confirmationPrompt changes", async () => {
    await syncConsents({
      terms: {
        ...baseDef,
        checkboxes: [{confirmationPrompt: "Sure?", label: "Agree", required: true}],
      },
    });
    const updated = {
      ...baseDef,
      checkboxes: [{confirmationPrompt: "Are you sure?", label: "Agree", required: true}],
    };
    const result = await syncConsents({terms: updated});
    expect(result.updated).toEqual(["terms"]);
  });

  it("leaves unchanged forms alone with checkboxes present", async () => {
    const withCheckboxes = {
      ...baseDef,
      checkboxes: [{confirmationPrompt: "Sure?", label: "Agree", required: true}],
    };
    await syncConsents({terms: withCheckboxes});
    const result = await syncConsents({terms: withCheckboxes});
    expect(result.unchanged).toEqual(["terms"]);
  });

  it("dry run does not create new versions", async () => {
    await syncConsents({terms: baseDef});
    const updated = {...baseDef, title: "Updated"};
    const result = await syncConsents({terms: updated}, {dryRun: true});
    expect(result.updated).toEqual(["terms"]);
    const forms = await ConsentForm.find({slug: "terms"});
    expect(forms).toHaveLength(1); // No new version created
  });

  it("dry run does not deactivate forms", async () => {
    await syncConsents({privacy: {...baseDef, title: "Privacy", type: "privacy"}, terms: baseDef});
    const result = await syncConsents({terms: baseDef}, {deactivateRemoved: true, dryRun: true});
    expect(result.deactivated).toEqual(["privacy"]);
    const privacy = await ConsentForm.findOne({slug: "privacy"});
    expect(privacy?.active).toBe(true); // Still active
  });

  describe("versionEvent", () => {
    it("records a pending event with the definition's notify on the first version", async () => {
      await syncConsents({terms: {...baseDef, notify: true}});

      const v1 = await ConsentForm.findOne({slug: "terms", version: 1});
      expect(v1?.versionEvent?.status).toBe("pending");
      expect(v1?.versionEvent?.notify).toBe(true);
      expect(v1?.versionEvent?.claimedAt).toBeUndefined();
    });

    it("defaults notify to false on a later version when the definition omits it", async () => {
      await syncConsents({terms: {...baseDef, notify: true}});
      await syncConsents({terms: {...baseDef, content: {en: "# Changed"}}});

      const v2 = await ConsentForm.findOne({slug: "terms", version: 2});
      expect(v2?.versionEvent?.status).toBe("pending");
      expect(v2?.versionEvent?.notify).toBe(false);
      const v1 = await ConsentForm.findOne({slug: "terms", version: 1});
      expect(v1?.versionEvent?.notify).toBe(true);
    });

    it("treats a notify-only change as unchanged and creates no version", async () => {
      await syncConsents({terms: baseDef});
      const result = await syncConsents({terms: {...baseDef, notify: true}});

      expect(result.unchanged).toEqual(["terms"]);
      expect(await ConsentForm.countDocuments({slug: "terms"})).toBe(1);
      const v1 = await ConsentForm.findOne({slug: "terms", version: 1});
      expect(v1?.versionEvent?.status).toBe("pending");
      expect(v1?.versionEvent?.notify).toBe(false);
    });

    it("defaults notify to false when the definition omits it", async () => {
      await syncConsents({terms: baseDef});

      const v1 = await ConsentForm.findOne({slug: "terms", version: 1});
      expect(v1?.versionEvent?.status).toBe("pending");
      expect(v1?.versionEvent?.notify).toBe(false);
    });

    it("writes nothing in dry run", async () => {
      await syncConsents({terms: {...baseDef, notify: true}}, {dryRun: true});

      expect(await ConsentForm.countDocuments({slug: "terms"})).toBe(0);
      await syncConsents({terms: {...baseDef, notify: true}});
      const v1 = await ConsentForm.findOne({slug: "terms", version: 1});
      expect(v1?.versionEvent?.status).toBe("pending");
    });
  });
});
