import http from 'node:http';

async function req(path, method = 'GET', body = null) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: '127.0.0.1',
      port: 3000,
      path,
      method,
      headers: {
        'Content-Type': 'application/json'
      }
    };
    const r = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, body: data ? JSON.parse(data) : null, raw: data });
        } catch {
          resolve({ status: res.statusCode, headers: res.headers, raw: data });
        }
      });
    });
    r.on('error', reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

async function runTests() {
  console.log('====================================================');
  console.log('       FRESNEL FULL SYSTEM INTEGRATION TEST');
  console.log('====================================================\n');
  const results = [];
  function assert(name, condition, extra = '') {
    if (condition) {
      console.log('✓ PASS:', name);
      results.push({ name, pass: true });
    } else {
      console.error('✗ FAIL:', name, extra);
      results.push({ name, pass: false, extra });
    }
  }

  // 1. Health & Config endpoint
  const config = await req('/api/config');
  assert('GET /api/config returns 200', config.status === 200);
  assert('Config brand is Fresnel', config.body?.brand === 'Fresnel');
  assert('Config lore quote is present', typeof config.body?.lore?.quote === 'string');
  assert('Config GCP project is phantom-gdemo-1', config.body?.agentConfig?.gcpProject === 'phantom-gdemo-1');

  // 2. Agent Info endpoint
  const agentInfo = await req('/api/agent/info');
  assert('GET /api/agent/info returns 200', agentInfo.status === 200);
  assert('Agent info specifies antigravity-preview-09-2026', agentInfo.body?.agent?.agentHarness === 'antigravity-preview-09-2026');

  // 3. Static Code Audit (Run 1) in Demo Mode
  const auditStart = await req('/api/audit/start', 'POST', {
    mode: 'demo',
    repoUrl: 'https://github.com/fresnel-sandbox/lumina-web-app'
  });
  assert('POST /api/audit/start returns 201', auditStart.status === 201);
  const sessionId = auditStart.body?.id;
  assert('Audit session ID generated', typeof sessionId === 'string' && sessionId.startsWith('fresnel-'));
  assert('Categories improved populated', Array.isArray(auditStart.body?.categoriesImproved) && auditStart.body.categoriesImproved.length > 0);

  // 4. Status polling
  const status1 = await req(`/api/audit/${sessionId}/status`);
  assert('GET /api/audit/:id/status returns 200', status1.status === 200);
  assert('Session has steps array', Array.isArray(status1.body?.steps) && status1.body.steps.length > 0);

  // 5. Fast-Forward
  const ff = await req(`/api/audit/${sessionId}/fast-forward`, 'POST');
  assert('POST /api/audit/:id/fast-forward returns 200', ff.status === 200);
  assert('Session status is completed', ff.body?.status === 'completed');
  assert('Commits generated (15 total)', Array.isArray(ff.body?.commits) && ff.body.commits.length === 15);

  // Verify all 5 categories present in Run 1 (Performance, Accessibility, Best Practices, SEO, Security)
  const cats = new Set(ff.body.commits.map(c => c.category));
  assert('Run 1 includes performance', cats.has('performance'));
  assert('Run 1 includes accessibility', cats.has('accessibility'));
  assert('Run 1 includes best-practices', cats.has('best-practices'));
  assert('Run 1 includes seo', cats.has('seo'));
  assert('Run 1 includes security (light web app security findings)', cats.has('security'));

  // 6. Patch generation
  const patchRes = await req(`/api/audit/${sessionId}/patch`, 'POST', {
    selectedCommitIds: ['commit-perf-1', 'commit-a11y-1']
  });
  assert('POST /api/audit/:id/patch returns 200', patchRes.status === 200);
  assert('Patch content includes git mailbox format', patchRes.body?.patchContent?.includes('From ') && patchRes.body?.patchContent?.includes('Subject: [PATCH'));
  assert('Instructions include git am command', patchRes.body?.instructions?.applyAmCmd?.includes('git am --3way'));

  // Direct diff file download
  const patchDiff = await req(`/api/audit/${sessionId}/patch.diff?commits=commit-perf-1,commit-a11y-1`);
  assert('GET /api/audit/:id/patch.diff returns 200 text/x-diff', patchDiff.status === 200 && patchDiff.headers['content-type']?.includes('text/x-diff'));

  // 7. Pull Request CLI bundle generation (1-click terminal command)
  const prRes = await req(`/api/audit/${sessionId}/pr`, 'POST', {
    selectedCommitIds: ['commit-perf-1', 'commit-a11y-1', 'commit-sec-1']
  });
  assert('POST /api/audit/:id/pr returns 201', prRes.status === 201);
  assert('PR contains terminalCommand with git am and gh pr create', 
    prRes.body?.terminalCommand?.includes('git am --3way') && 
    prRes.body?.terminalCommand?.includes('gh pr create'));
  assert('PR contains shortTerminalCommand', prRes.body?.shortTerminalCommand?.includes('git am --3way'));

  // 8. Run 2: Lighthouse Report JSON (LHR) Deep Analysis
  const lhrStart = await req(`/api/audit/${sessionId}/lhr-start`, 'POST', {
    lhrJson: JSON.stringify(config.body?.sampleLhrJson || {})
  });
  assert('POST /api/audit/:id/lhr-start returns 201', lhrStart.status === 201);
  const lhrSessionId = lhrStart.body?.id;
  assert('LHR session ID generated', typeof lhrSessionId === 'string' && lhrSessionId.startsWith('fresnel-lhr-'));
  assert('LHR runPhase is lhr', lhrStart.body?.runPhase === 'lhr');

  // Fast-forward LHR
  const lhrFf = await req(`/api/audit/${lhrSessionId}/fast-forward`, 'POST');
  assert('LHR fast-forward returns completed', lhrFf.body?.status === 'completed');
  assert('LHR excludes security category', !lhrFf.body?.commits?.some(c => c.category === 'security'));
  assert('LHR commits contain targeted DOM selectors and audits', 
    lhrFf.body?.commits?.some(c => Boolean(c.lhrAreaImproved) && Boolean(c.lhrTargetSelector)));

  // LHR PR CLI command
  const lhrPr = await req(`/api/audit/${lhrSessionId}/pr`, 'POST', {
    selectedCommitIds: lhrFf.body?.commits?.map(c => c.id) || []
  });
  assert('LHR PR command targets LHR branch', lhrPr.body?.headBranch?.includes('fresnel/lhr-targeted'));

  // 9. Root HTML delivery check
  const rootHtml = await req('/');
  assert('Root / returns 200 OK', rootHtml.status === 200);
  assert('Root serves Fresnel application shell', rootHtml.raw?.includes('<app-root>') || rootHtml.raw?.includes('id="app-stage"'));

  console.log('\n====================================================');
  const passed = results.filter(r => r.pass).length;
  const total = results.length;
  console.log(`TEST SUMMARY: ${passed} / ${total} tests passed`);
  console.log('====================================================\n');
  if (passed === total) {
    console.log('🎉 ALL SYSTEM TESTS PASSED SUCCESSFULLY!');
  } else {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Test runner failure:', err);
  process.exit(1);
});
