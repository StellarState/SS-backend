const fs = require('node:fs');
const path = require('node:path');

const waiverFile = path.join(__dirname, '..', 'security', 'dependency-waivers.json');
const requiredFields = [
  'waiverId',
  'findingId',
  'package',
  'owner',
  'expiresOn',
  'remediationTicket',
  'justification',
];
const allowedFields = new Set(requiredFields);

function fail(message) {
  console.error(`Dependency waiver validation failed: ${message}`);
  process.exitCode = 1;
}

function escapeMarkdown(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function writeSummary(report) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const lines = [
    '## Dependency vulnerability waivers',
    '',
    `Evaluated on ${report.evaluatedOn}; ${report.waiverCount} waiver(s), ${report.activeCount} active.`,
    '',
    '| Status | Finding | Package | Owner | Expires | Remediation ticket | Risk acceptance |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  if (report.waivers.length === 0) {
    lines.push('| - | - | - | - | - | - | No dependency waivers configured. |');
  } else {
    for (const waiver of report.waivers) {
      lines.push(
        `| ${waiver.status} | ${escapeMarkdown(waiver.findingId)} | ${escapeMarkdown(waiver.package)} | ${escapeMarkdown(waiver.owner)} | ${waiver.expiresOn} | ${escapeMarkdown(waiver.remediationTicket)} | ${escapeMarkdown(waiver.justification)} |`,
      );
    }
  }

  fs.appendFileSync(summaryPath, `${lines.join('\n')}\n`);
}

function validate() {
  let document;
  try {
    document = JSON.parse(fs.readFileSync(waiverFile, 'utf8'));
  } catch (error) {
    fail(`cannot read ${path.relative(process.cwd(), waiverFile)}: ${error.message}`);
    return;
  }

  if (
    !document ||
    typeof document !== 'object' ||
    Array.isArray(document) ||
    document.version !== 1 ||
    !Array.isArray(document.waivers)
  ) {
    fail('expected an object with version 1 and a waivers array.');
    return;
  }

  const ids = new Set();
  for (const [index, waiver] of document.waivers.entries()) {
    const label = `waivers[${index}]`;
    if (!waiver || typeof waiver !== 'object' || Array.isArray(waiver)) {
      fail(`${label} must be an object.`);
      return;
    }

    const missing = requiredFields.filter(
      (field) => typeof waiver[field] !== 'string' || waiver[field].trim() === '',
    );
    const unknown = Object.keys(waiver).filter((field) => !allowedFields.has(field));
    if (missing.length > 0 || unknown.length > 0) {
      const details = [];
      if (missing.length > 0) details.push(`missing non-empty fields: ${missing.join(', ')}`);
      if (unknown.length > 0) details.push(`unknown fields: ${unknown.join(', ')}`);
      fail(`${label} ${details.join('; ')}.`);
      return;
    }

    if (ids.has(waiver.waiverId)) {
      fail(`${label} duplicates waiverId "${waiver.waiverId}".`);
      return;
    }
    ids.add(waiver.waiverId);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(waiver.expiresOn)) {
      fail(`${label}.expiresOn must be a valid YYYY-MM-DD date.`);
      return;
    }
    const expiry = new Date(`${waiver.expiresOn}T00:00:00.000Z`);
    if (Number.isNaN(expiry.getTime()) || expiry.toISOString().slice(0, 10) !== waiver.expiresOn) {
      fail(`${label}.expiresOn must be a valid YYYY-MM-DD date.`);
      return;
    }
  }

  const evaluatedOn = new Date().toISOString().slice(0, 10);
  const waivers = document.waivers.map((waiver) => ({
    ...waiver,
    status: waiver.expiresOn < evaluatedOn ? 'expired' : 'active',
  }));
  const activeCount = waivers.filter((waiver) => waiver.status === 'active').length;
  const report = {
    evaluatedOn,
    valid: activeCount === waivers.length,
    waiverCount: waivers.length,
    activeCount,
    waivers,
  };

  console.log(JSON.stringify(report, null, 2));
  writeSummary(report);

  if (!report.valid) {
    fail(
      `expired waiver(s): ${waivers
        .filter((waiver) => waiver.status === 'expired')
        .map((waiver) => waiver.waiverId)
        .join(', ')}.`,
    );
  }
}

validate();
