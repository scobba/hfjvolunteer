import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, plain } from './boot.mjs';

const DOCS = [
  ['phi_policy', 'PHI Policy', '1.0', '2026-03-08', '# PHI Policy\nRead this.'],
  ['confidentiality', 'Confidentiality Agreement', '1.0', '2026-03-08', '# Confidentiality\nName: {{Name}}\nRole: {{Role}}'],
  ['background_auth', 'Background Check Authorization', '1.0', '', '# Background\nDOB: {{DateOfBirth}}\nAddress: {{Address}}'],
  ['vpa', 'Volunteer Provider Agreement', '1.0', '', '# VPA\nBetween HFJ and {{Name}}, beginning {{Date}}.'],
  ['bh_agreement', 'BH Agreement', '1.0', '', '# BH\n{{Name}} supervised by {{SupervisingClinician}} ({{SupervisorLicense}}).'],
  ['attestation', 'Annual Attestation', '1.0', '', '# Attestation\nAll true.']
];

function setup(opts) {
  const ctx = boot(opts);
  const { app, gas } = ctx;
  app.setupTabs();
  app.updateRow_('Admins', 2, { Name: 'Anthony Walls' });
  const sh = gas.main.getSheetByName('Documents');
  DOCS.forEach((d) => sh.appendRow([...d, '']));
  // As the CSV import leaves them: plain text, not the number Sheet.appendRow made of "1.0".
  sh.rows.slice(1).forEach((r, i) => { r[2] = DOCS[i][2]; });
  return ctx;
}

const tokenFrom = (mail, param) => mail.body.match(new RegExp('[?]' + param + '=([a-f0-9]{64})'))[1];
const sig = { typedName: 'Ann Lee', image: 'data:image/png;base64,iVBORw0KGgo=', consent: true };
const pdfFile = { name: 'license.pdf', mime: 'application/pdf', base64: Buffer.from('%PDF-1.7 test').toString('base64') };

function allCells(gas) {
  return gas.main.getSheets().flatMap((s) => s.rows.flat()).map(String).join('\n');
}

test('invite → portal → license upload → sign/acknowledge → countersign → requirements complete', () => {
  const { app, gas } = setup();
  const res = plain(app.api_bulkInvite('Ann Lee, ann@example.com, MD', 'Active'));
  assert.deepEqual(res, { created: 1, invited: 1, skipped: [], errors: [] });
  const invite = gas.sent.find((m) => m.to === 'ann@example.com');
  assert.match(invite.body, /https:\/\/script\.google\.com\/macros\/s\/PORTAL\/exec\?t=/);
  const token = tokenFrom(invite, 't');
  assert.ok(!allCells(gas).includes(token), 'only the hash is stored');

  let s = app.portal_bootstrap(token);
  assert.equal(s.volunteer.Name, 'Ann Lee');
  assert.equal(s.lookups['CA Physician & Surgeon License'].url, 'https://www.mbc.ca.gov/License-Verification/default.aspx');
  assert.ok(gas.files[app.readRows_('Volunteers')[0].FolderId], 'their own folder exists');
  assert.equal(Object.values(gas.files).find((f) => f.name === 'HFJ Volunteers').mimeType, 'application/vnd.google-apps.folder');
  assert.ok(gas.permissions.some((p) => p.emailAddress === 'anthony@hfjvc.org'), 'admins can open the folders');

  assert.throws(() => app.portal_saveProfile(token, { Phone: '' }), /phone/);
  s = app.portal_saveProfile(token, { Phone: '805-555-0100', CallTargetPerMonth: '2', Name: 'Hacker', Status: 'Departed' });
  const v = app.readRows_('Volunteers')[0];
  assert.equal(v.Name, 'Ann Lee', 'name is not volunteer-editable');
  assert.equal(v.Status, 'Active');
  assert.equal(v.CallTargetPerMonth, 2);

  assert.throws(() => app.portal_saveCredential(token, { Type: 'CA Physician & Surgeon License', LicenseNumber: 'A1', ExpirationDate: '2027-06-30' }, null), /attach/);
  assert.throws(() => app.portal_saveCredential(token, { Type: 'CA Physician & Surgeon License', LicenseNumber: 'A1', ExpirationDate: '2027-06-30' },
    { name: 'x.pdf', mime: 'application/pdf', base64: Buffer.from('<html>').toString('base64') }), /Only PDF or image/);
  const before = gas.sent.length;
  s = app.portal_saveCredential(token, { Type: 'CA Physician & Surgeon License', LicenseNumber: 'A1', ExpirationDate: '2027-06-30', VerifiedBy: 'me' }, pdfFile);
  const cred = app.readRows_('Credentials')[0];
  assert.equal(cred.VerifiedBy, '', 'volunteers cannot verify');
  assert.match(cred.UploadedDocUrl, /drive\.google\.com\/file\/d\//);
  assert.ok(gas.sent.slice(before).some((m) => /Verify: CA Physician/.test(m.subject)), 'admins told at once');
  assert.equal(plain(s.tasks).find((t) => t.key === 'license-0').status, 'waiting');

  app.portal_acknowledge(token, 'phi_policy');
  assert.throws(() => app.portal_sign(token, 'confidentiality', Object.assign({}, sig, { consent: false, fields: { Role: 'MD' } })), /electronically/);
  app.portal_sign(token, 'confidentiality', Object.assign({ fields: { Role: 'MD' } }, sig));
  app.portal_sign(token, 'background_auth', Object.assign({ fields: {
    LegalName: 'Ann Lee', DateOfBirth: '1980-02-29', Phone: '805', Email: 'ann@example.com', Address: '1 Secret Lane'
  } }, sig));
  assert.ok(!allCells(gas).includes('1 Secret Lane') && !allCells(gas).includes('1980-02-29'), 'background answers never reach the sheet');
  const bgPdf = Object.values(gas.files).find((f) => /Background Check Authorization/.test(f.name));
  assert.match(bgPdf.media.html, /1 Secret Lane/, '…only the signed PDF');

  assert.throws(() => app.portal_sign(token, 'add_a_supervision', sig), /doesn't apply/);
  app.portal_sign(token, 'vpa', sig);
  assert.throws(() => app.portal_sign(token, 'vpa', sig), /already signed/);
  s = app.portal_sign(token, 'attestation', sig);
  assert.equal(app.readRows_('Volunteers')[0].LastAttestationDate, '2026-10-09');

  const reqs = () => Object.fromEntries(app.readRows_('Requirements').map((r) => [r.RequirementKey, r]));
  assert.equal(reqs().hipaa.Status, 'Complete');
  assert.match(reqs().hipaa.DocumentUrl, /drive\.google\.com/);
  assert.equal(reqs().bg_auth.Status, 'Complete');
  assert.equal(reqs().vpa.Status, 'Not started', 'waits for HFJ');
  assert.ok(gas.sent.some((m) => /Countersign: Volunteer Provider Agreement/.test(m.subject)));

  const dash = plain(app.api_dashboard());
  assert.equal(dash.awaitingHfj.length, 1);
  assert.throws(() => app.api_countersign([dash.awaitingHfj[0].signatureId], { typedName: 'Anthony Walls', image: sig.image }), /title/);
  app.api_countersign([dash.awaitingHfj[0].signatureId], { typedName: 'Anthony Walls', title: 'CEO', image: sig.image });
  assert.equal(reqs().vpa.Status, 'Complete');
  const vpaPdf = Object.values(gas.files).filter((f) => /Volunteer Provider Agreement/.test(f.name)).pop();
  assert.match(vpaPdf.media.html, /Between HFJ and <span class="filled">Ann Lee/);
  assert.match(vpaPdf.media.html, /Anthony Walls, CEO/);
  assert.equal(plain(app.api_dashboard()).awaitingHfj.length, 0);

  const actions = app.readRows_('AuditLog').map((r) => r.Action);
  for (const a of ['token.issue', 'volunteer.invite', 'portal.open', 'portal.credential', 'document.sign', 'document.acknowledge', 'document.countersign'])
    assert.ok(actions.includes(a), a);
});

test('editing the Documents tab after signing does not change what was countersigned', () => {
  const { app, gas } = setup();
  app.api_bulkInvite('Ann Lee, ann@example.com, MD', 'Prospective');
  const token = tokenFrom(gas.sent[0], 't');
  app.portal_sign(token, 'vpa', sig);
  const sh = gas.main.getSheetByName('Documents');
  const row = sh.rows.findIndex((r) => r[0] === 'vpa');
  sh.rows[row][4] = '# VPA\nNEW WORDING';
  const id = plain(app.api_dashboard()).awaitingHfj[0].signatureId;
  app.api_countersign([id], { typedName: 'Anthony Walls', title: 'CEO', image: sig.image });
  const pdf = Object.values(gas.files).filter((f) => /Volunteer Provider Agreement/.test(f.name)).pop();
  assert.doesNotMatch(pdf.media.html, /NEW WORDING/);
});

test('BH trainee: supervisor signs through their own one-time link, then HFJ', () => {
  const { app, gas } = setup();
  app.api_bulkInvite('Cy Diaz, cy@example.com, AMFT', 'Prospective');
  const token = tokenFrom(gas.sent.find((m) => m.to === 'cy@example.com'), 't');
  const fields = { SupervisingClinician: 'Dr. Sue Pervisor', SupervisorLicense: 'LMFT 12345', SupervisorEmail: 'Sue@Clinic.org',
    TrainingProgram: 'MFT', Institution: 'CSUCI' };
  assert.throws(() => app.portal_sign(token, 'bh_agreement', Object.assign({ fields: { SupervisingClinician: 'X' } }, sig)), /required/);
  app.portal_sign(token, 'bh_agreement', Object.assign({ fields }, sig));
  const mail = gas.sent.find((m) => m.to === 'sue@clinic.org');
  assert.ok(mail, 'supervisor emailed');
  const stoken = tokenFrom(mail, 's');
  assert.match(app.supervisor_bootstrap(stoken).html, /Dr\. Sue Pervisor/);
  app.supervisor_sign(stoken, Object.assign({}, sig, { typedName: 'Sue Pervisor' }));
  assert.throws(() => app.supervisor_sign(stoken, sig), /no longer valid/, 'one-time link');
  const s = app.readRows_('Signatures').find((r) => r.DocKey === 'bh_agreement');
  assert.equal(s.Status, 'Awaiting HFJ');
  app.api_countersign([s.SignatureID], { typedName: 'Anthony Walls', title: 'CEO', image: sig.image });
  const req = app.readRows_('Requirements').find((r) => r.RequirementKey === 'bh_agreement');
  assert.equal(req.Status, 'Complete');
  const pdf = Object.values(gas.files).filter((f) => /BH Agreement/.test(f.name)).pop();
  assert.match(pdf.media.html, /Supervising clinician/);
});

test('links: revoked or replaced links stop working; departed volunteers are locked out', () => {
  const { app, gas } = setup();
  app.api_bulkInvite('Ann Lee, ann@example.com, MD', 'Active');
  const first = tokenFrom(gas.sent[0], 't');
  const id = app.readRows_('Volunteers')[0].VolunteerID;
  app.api_invite(id);
  const second = tokenFrom(gas.sent.filter((m) => m.to === 'ann@example.com').pop(), 't');
  assert.throws(() => app.portal_bootstrap(first), /no longer valid/);
  app.portal_bootstrap(second);
  app.api_revokeLink(id);
  assert.throws(() => app.portal_bootstrap(second), /no longer valid/);
  app.api_invite(id);
  const third = tokenFrom(gas.sent.filter((m) => m.to === 'ann@example.com').pop(), 't');
  app.api_updateVolunteer(id, { Status: 'Departed' });
  assert.throws(() => app.portal_bootstrap(third), /no longer valid/);
  assert.throws(() => app.portal_bootstrap('not-a-token'), /no longer valid/);
});

test('admin uploads of existing signed documents; background reports are refused', () => {
  const { app, gas } = setup();
  const id = app.api_createVolunteer({ Name: 'Ann Lee', Email: 'ann@example.com', Credential: 'MD', Status: 'Active' });
  const reqs = () => Object.fromEntries(app.readRows_('Requirements').map((r) => [r.RequirementKey, r]));
  const url = app.api_uploadRequirementDocument(reqs().vpa.RequirementID, pdfFile, '2025-09-01');
  assert.equal(reqs().vpa.Status, 'Complete');
  assert.equal(reqs().vpa.CompletedDate, '2025-09-01');
  assert.equal(reqs().vpa.DocumentUrl, url);
  assert.ok(Object.values(gas.files).some((f) => f.name === '2025-09-01 Lee, Ann – Volunteer Provider Agreement.pdf'));
  assert.throws(() => app.api_uploadRequirementDocument(reqs().bg_determination.RequirementID, pdfFile, ''), /never stored/);
  assert.throws(() => app.api_uploadRequirementDocument(reqs().license.RequirementID, pdfFile, ''), /calculated/);
  // The portal then shows the VPA as on file, not to sign again.
  app.api_invite(id);
  const t = plain(app.portal_bootstrap(tokenFrom(gas.sent.pop(), 't')).tasks);
  assert.equal(t.find((x) => x.key === 'doc-vpa').note, 'On file with HFJ.');
});

test('without a deployed portal, invites fail before anyone is created', () => {
  const { app } = setup({ urls: false });
  assert.throws(() => app.api_bulkInvite('Ann Lee, ann@example.com, MD', 'Active'), /isn't deployed/);
  assert.equal(app.readRows_('Volunteers').length, 0);
});

test('nothing is ever shared publicly, and the portal never hands out Drive links', () => {
  const { app, gas } = setup();
  app.updateRow_('Admins', 2, { Name: 'Anthony Walls' });
  app.appendRow_('Admins', { Email: 'someone@gmail.com', Name: 'Outsider', Active: true });
  app.api_bulkInvite('Ann Lee, ann@example.com, MD', 'Active');
  const token = tokenFrom(gas.sent[0], 't');
  let state = app.portal_bootstrap(token);
  state = app.portal_saveCredential(token, { Type: 'CA Physician & Surgeon License', LicenseNumber: 'A1', ExpirationDate: '2027-06-30' }, pdfFile);
  app.portal_acknowledge(token, 'phi_policy');
  state = app.portal_sign(token, 'confidentiality', Object.assign({ fields: { Role: 'MD' } }, sig));
  assert.doesNotMatch(JSON.stringify(state), /drive\.google\.com|file\d+/, 'portal state carries no Drive links or file ids');
  assert.ok(gas.permissions.length >= 1);
  for (const p of gas.permissions) {
    assert.equal(p.type, 'user');
    assert.match(p.emailAddress, /@hfjvc\.org$/);
  }
  assert.ok(!gas.permissions.some((p) => p.emailAddress === 'someone@gmail.com'), 'off-domain "admin" refused');
  assert.ok(app.readRows_('AuditLog').some((r) => r.Action === 'drive.share.error'));
});

test('a new policy Version: dashboard lists who is behind, the daily job emails a fresh link, re-acknowledging clears it', () => {
  const { app, gas } = setup();
  app.api_bulkInvite('Ann Lee, ann@example.com, MD', 'Active');
  const first = tokenFrom(gas.sent[0], 't');
  app.portal_acknowledge(first, 'phi_policy');
  app.dailyJob();
  assert.equal(plain(app.api_dashboard()).outdated.length, 0);
  assert.ok(!gas.sent.some((m) => /updated/.test(m.subject)));

  const sh = gas.main.getSheetByName('Documents');
  const row = sh.rows.findIndex((r) => r[0] === 'phi_policy');
  sh.rows[row][2] = '1.1';
  sh.rows[row][4] = '# PHI Policy\nNew EMR steps.';
  const d = plain(app.api_dashboard());
  assert.deepEqual(d.outdated.map((r) => r.documents.map((o) => o.signedVersion + '>' + o.version)), [['1.0>1.1']]);

  app.dailyJob();
  const mails = gas.sent.filter((m) => m.to === 'ann@example.com' && /HFJ updated PHI Policy/.test(m.subject));
  assert.equal(mails.length, 1);
  app.dailyJob();
  assert.equal(gas.sent.filter((m) => /HFJ updated/.test(m.subject)).length, 1, 'once per interval');
  assert.throws(() => app.portal_bootstrap(first), /no longer valid/, 'the email carries the new link');
  const token = tokenFrom(mails[0], 't');
  const task = plain(app.portal_bootstrap(token).tasks).find((t) => t.key === 'doc-phi_policy');
  assert.equal(task.status, 'todo');
  assert.match(task.note, /version 1\.1/);

  app.portal_acknowledge(token, 'phi_policy');
  assert.equal(plain(app.api_dashboard()).outdated.length, 0);
  assert.deepEqual(plain(app.readRows_('Signatures').filter((s) => s.DocKey === 'phi_policy').map((s) => s.DocVersion)), ['1.0', '1.1']);
  assert.ok(app.readRows_('AuditLog').some((a) => a.Action === 'reminder.documentUpdate'));
});

test('versions survive Sheets: "1.0" stays text, and rows already stored as the number 1 still match "1.0"', () => {
  const { app, gas } = setup();
  app.api_bulkInvite('Ann Lee, ann@example.com, MD', 'Active');
  const token = tokenFrom(gas.sent[0], 't');
  app.portal_acknowledge(token, 'phi_policy');
  app.portal_sign(token, 'confidentiality', Object.assign({ fields: { Role: 'MD' } }, sig));
  const sigs = gas.main.getSheetByName('Signatures');
  const col = sigs.rows[0].indexOf('DocVersion');
  assert.deepEqual(plain(sigs.rows.slice(1).map((r) => r[col])), ['1.0', '1.0'], 'written as text');

  sigs.rows.slice(1).forEach((r) => { r[col] = 1; }); // what the live Sheet holds from before the fix
  assert.equal(plain(app.api_dashboard()).outdated.length, 0);
  assert.equal(plain(app.portal_bootstrap(token).tasks).find((t) => t.key === 'doc-confidentiality').status, 'done');
  assert.throws(() => app.portal_sign(token, 'confidentiality', Object.assign({ fields: { Role: 'MD' } }, sig)), /already signed/);
  const before = sigs.rows.length;
  app.portal_acknowledge(token, 'phi_policy');
  assert.equal(sigs.rows.length, before, 'no duplicate acknowledgment');
  app.dailyJob();
  assert.ok(!gas.sent.some((m) => /HFJ updated/.test(m.subject)));
});

test('non-medical volunteers: no license or call, their own agreement, PHI training and background check, HFJ countersigns', () => {
  const { app, gas } = setup();
  gas.main.getSheetByName('Documents').appendRow(['support_agreement', 'Non-Medical Volunteer Agreement', '1.0', '', '# Agreement\n{{Name}} volunteers as {{Role}}.', '']);
  const res = plain(app.api_bulkInvite('Dana Ruiz, dana@example.com, Case Management\nLee Park, lee@example.com, patient navigator', 'Prospective'));
  assert.deepEqual([res.created, res.errors], [2, []]);
  assert.deepEqual(plain(app.readRows_('Volunteers').map((v) => [v.Credential, v.Category])), [['Case Management', 'Support'], ['Patient Support', 'Support']]);

  const token = tokenFrom(gas.sent.find((m) => m.to === 'dana@example.com'), 't');
  let s = plain(app.portal_bootstrap(token));
  assert.equal(s.calendar, null, 'no call calendar');
  assert.ok(!s.tasks.some((t) => t.type === 'credential'), 'no license step');
  assert.deepEqual(s.tasks.filter((t) => t.docKey).map((t) => t.docKey), ['background_auth', 'phi_policy', 'confidentiality', 'support_agreement', 'support_attestation']);
  assert.deepEqual(s.tasks.filter((t) => t.type === 'hfj').map((t) => t.title), ['Background check determination', 'Volunteer orientation completed']);
  assert.match(s.forms.support_agreement.html, /volunteers as <span class="filled">Case Management/);

  app.portal_acknowledge(token, 'phi_policy');
  app.portal_sign(token, 'confidentiality', Object.assign({ fields: { Role: 'Case Management' } }, sig));
  app.portal_sign(token, 'support_agreement', Object.assign({ fields: { Role: 'Case Management' } }, sig));
  const id = plain(app.api_dashboard()).awaitingHfj.find((r) => r.title === 'Non-Medical Volunteer Agreement').signatureId;
  app.api_countersign([id], { typedName: 'Anthony Walls', title: 'CEO', image: sig.image });
  const req = (k) => app.readRows_('Requirements').find((r) => r.VolunteerID === 'HFJV-00001' && r.RequirementKey === k);
  assert.equal(req('support_agreement').Status, 'Complete');
  assert.equal(req('hipaa').Status, 'Complete');
  const keys = app.readRows_('Requirements').filter((r) => r.VolunteerID === 'HFJV-00001').map((r) => r.RequirementKey).sort();
  assert.deepEqual(plain(keys), ['attestation', 'bg_auth', 'bg_determination', 'hipaa', 'orientation', 'support_agreement']);
  assert.throws(() => app.portal_calendar(token, '2026-10'), /physicians, NPs and PAs/);
});

test('the annual attestation: providers sign the license version, non-medical volunteers their own', () => {
  const { app, gas } = setup();
  gas.main.getSheetByName('Documents').appendRow(['support_attestation', 'Annual Volunteer Attestation (Non-Medical)', '1.0', '', '# Attestation\nNo license here.', '']);
  app.api_bulkInvite('Ann Lee, ann@example.com, MD\nDana Ruiz, dana@example.com, Case Management', 'Active');
  const tok = (e) => tokenFrom(gas.sent.filter((m) => m.to === e).pop(), 't');
  const md = plain(app.portal_bootstrap(tok('ann@example.com')));
  const cm = plain(app.portal_bootstrap(tok('dana@example.com')));
  assert.ok(md.tasks.some((t) => t.docKey === 'attestation') && !md.tasks.some((t) => t.docKey === 'support_attestation'));
  assert.ok(cm.tasks.some((t) => t.docKey === 'support_attestation') && !cm.tasks.some((t) => t.docKey === 'attestation'));
  assert.throws(() => app.portal_sign(tok('dana@example.com'), 'attestation', sig), /doesn't apply/);
  app.portal_sign(tok('dana@example.com'), 'support_attestation', sig);
  const dana = app.readRows_('Volunteers').find((v) => v.Email === 'dana@example.com');
  assert.equal(dana.LastAttestationDate, '2026-10-09', 'counts as their annual attestation');
  assert.equal(plain(app.portal_bootstrap(tok('dana@example.com'))).tasks.find((t) => t.docKey === 'support_attestation').status, 'done');
});

test('nurses and CNAs sign the Nurse and CNA Volunteer Agreement, HFJ countersigns, and the requirement completes', () => {
  const { app, gas } = setup();
  gas.main.getSheetByName('Documents').appendRow(['nurse_agreement', 'Nurse and CNA Volunteer Agreement', '1.0', '', '# Agreement\n{{Name}}, {{Role}}, license {{LicenseNumber}}.', '']);
  app.api_bulkInvite('Rita Lee, rita@example.com, RN', 'Prospective');
  const token = tokenFrom(gas.sent.find((m) => m.to === 'rita@example.com'), 't');
  app.portal_saveCredential(token, { Type: 'CA Registered Nurse License', LicenseNumber: 'RN 95123', ExpirationDate: '2027-06-30' }, pdfFile);
  const s = plain(app.portal_bootstrap(token));
  const form = s.forms.nurse_agreement;
  assert.deepEqual(form.fields.map((f) => [f.key, f.value]), [['Role', 'RN'], ['LicenseNumber', 'RN 95123']]);
  assert.match(form.html, /Rita Lee.*RN.*license <span class="filled">RN 95123/s);
  assert.throws(() => app.portal_sign(token, 'nurse_agreement', Object.assign({ fields: { Role: 'RN' } }, sig)), /License or certificate number is required/);
  app.portal_sign(token, 'nurse_agreement', Object.assign({ fields: { Role: 'RN', LicenseNumber: 'RN 95123' } }, sig));
  const id = plain(app.api_dashboard()).awaitingHfj.find((r) => r.title === 'Nurse and CNA Volunteer Agreement').signatureId;
  app.api_countersign([id], { typedName: 'Anthony Walls', title: 'CEO', image: sig.image });
  assert.equal(app.readRows_('Requirements').find((r) => r.RequirementKey === 'nurse_agreement').Status, 'Complete');
});
