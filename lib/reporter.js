'use strict';

function liveSummary(live) {
  if (!live) return null;
  return `${live.transport} -> ${live.era} (negotiated ${live.negotiatedVersion}, discover: ${live.discover}, ${live.elapsedMs}ms)`;
}

function schemaSummary(schemaCheck) {
  if (!schemaCheck) return null;
  const status = schemaCheck.errorCount === 0
    ? 'PASS'
    : `${schemaCheck.errorCount} mismatch(es)`;
  const src = schemaCheck.source ? ` [${schemaCheck.source}]` : '';
  return `official MCP ${schemaCheck.version} JSON Schema: ${status}${src}`;
}

function formatText(report, filePath) {
  const lines = [];
  lines.push(`MCP SpecGuard Audit — ${filePath}`);
  if (report.live) lines.push(`Live: ${liveSummary(report.live)}`);
  if (report.schemaCheck) lines.push(`Schema: ${schemaSummary(report.schemaCheck)}`);
  lines.push(`Score: ${report.score}/100 | Spec: ${report.version} -> ${report.targetSpec} | Tools: ${report.toolCount} | Tokens: ~${report.totalTokens}/${report.maxTokens}`);
  lines.push(`Counts: ${report.counts.errors} error(s), ${report.counts.warnings} warning(s), ${report.counts.security} security finding(s)`);
  lines.push('');

  if (report.findings.length === 0) {
    lines.push('PASS: No issues detected.');
    return lines.join('\n');
  }

  report.findings.forEach((f) => {
    const tag = f.category === 'security' ? 'SECURITY' : f.severity.toUpperCase();
    lines.push(`[${tag}] ${f.code}: ${f.title}`);
    lines.push(`  Why: ${f.detail}`);
    lines.push(`  Fix: ${f.fix}`);
  });

  if (report.live && report.live.warnings && report.live.warnings.length > 0) {
    lines.push('');
    lines.push('Live Probe Notes:');
    report.live.warnings.forEach((w) => lines.push(`  - ${w}`));
  }

  if (report.toolStats.length > 0) {
    lines.push('');
    lines.push('Top Tools by Estimated Tokens:');
    report.toolStats.slice(0, 5).forEach((t) => {
      lines.push(`  - ${t.name}: ~${t.tokens} tokens`);
    });
  }

  return lines.join('\n');
}

function formatMarkdown(report, filePath) {
  const status = report.counts.errors === 0 ? 'PASS' : 'FAIL';
  const lines = [];
  lines.push(`## MCP SpecGuard Report (${status})`);
  lines.push('');
  lines.push(`- **File**: \`${filePath}\``);
  if (report.live) {
    lines.push(`- **Live probe**: ${liveSummary(report.live)}`);
  }
  if (report.schemaCheck) {
    lines.push(`- **Official schema**: ${schemaSummary(report.schemaCheck)}`);
  }
  lines.push(`- **Health Score**: **${report.score}/100**`);
  lines.push(`- **Protocol**: \`${report.version}\` (target: \`${report.targetSpec}\`)`);
  lines.push(`- **Estimated Startup Tokens**: **~${report.totalTokens}** / budget \`${report.maxTokens}\``);
  lines.push(`- **Findings**: ${report.counts.errors} error(s), ${report.counts.warnings} warning(s), ${report.counts.security} security issue(s)`);
  lines.push('');

  if (report.findings.length === 0) {
    lines.push('All checks passed.');
    return lines.join('\n');
  }

  lines.push('| Severity | Code | Issue | Recommended Fix |');
  lines.push('| :--- | :--- | :--- | :--- |');
  report.findings.forEach((f) => {
    const tag = f.category === 'security' ? 'SECURITY' : f.severity.toUpperCase();
    lines.push(`| ${tag} | \`${f.code}\` | ${f.title} | ${f.fix} |`);
  });

  if (report.live && report.live.warnings && report.live.warnings.length > 0) {
    lines.push('');
    lines.push('**Live probe notes**');
    report.live.warnings.forEach((w) => lines.push(`- ${w}`));
  }

  return lines.join('\n');
}

module.exports = { formatText, formatMarkdown, liveSummary, schemaSummary };
