import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';

export async function testSafetyAdapters(db, f) {
  const require = createRequire(import.meta.url),
    Module = require('node:module'),
    load = Module._load,
    ts = require('../backends/express-api/node_modules/typescript'),
    { readFileSync } = require('node:fs'),
    oldTs = require.extensions['.ts'];
  require.extensions['.ts'] = (m, p) =>
    m._compile(
      ts.transpileModule(readFileSync(p, 'utf8'), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText,
      p
    );
  Module._load = function (name, ...rest) {
    if (name === '@prisma/client')
      return {
        PrismaClient: class {
          async $queryRaw(strings, ...values) {
            try {
              return (
                await db.query(
                  strings.reduce((s, p, i) => s + p + (i < values.length ? '$' + (i + 1) : ''), ''),
                  values
                )
              ).rows;
            } catch (e) {
              throw { meta: { code: e.code, message: e.message } };
            }
          }
        },
      };
    return load.call(this, name, ...rest);
  };
  const previous = process.env.JWT_SECRET,
    secret = 'safety-test-secret';
  process.env.JWT_SECRET = secret;
  const token = id => {
    const head = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
      body = Buffer.from(
        JSON.stringify({ id, tenantId: f.tenant, role: 'SUPER_ADMIN', exp: Date.now() / 1000 + 60 })
      ).toString('base64url');
    return 'Bearer ' + head + '.' + body + '.' + createHmac('sha256', secret).update(head + '.' + body).digest('base64url');
  };
  const app = require('../backends/express-api/node_modules/fastify')();
  let checks = 0;
  const eq = (a, b) => {
    assert.deepEqual(a, b);
    checks++;
  };
  try {
    await app.register(require('../backends/express-api/src/domains/crm/safetyRoutes.ts').default, {
      prefix: '/safety',
    });
    eq((await app.inject({ url: '/safety/checklists' })).statusCode, 401);
    eq((await app.inject({ url: '/safety/checklists', headers: { authorization: token(f.customerUser) } })).statusCode, 403);
    const list = await app.inject({ url: '/safety/checklists', headers: { authorization: token(f.techUser) } });
    eq(list.statusCode, 200);
    eq(list.headers['cache-control'], 'no-store');
    eq(list.json().map(c => c.id), [f.general.id]);
    eq(
      (await app.inject({ url: `/safety/jobs/${f.job}/requirements`, headers: { authorization: token(f.techUser2) } })).statusCode,
      404
    );
    const req = await app.inject({ url: `/safety/jobs/${f.job}/requirements`, headers: { authorization: token(f.techUser) } });
    eq([req.statusCode, req.json().required, req.json().satisfied], [200, true, false]);
    const missing = await app.inject({
      method: 'POST',
      url: `/safety/jobs/${f.job}/logs`,
      headers: { authorization: token(f.techUser) },
      payload: { responses: {} },
    });
    eq(missing.statusCode, 400);
    eq(/Confirm every required item/.test(missing.json().error), true);
    const ok = await app.inject({
      method: 'POST',
      url: `/safety/jobs/${f.job}/logs`,
      headers: { authorization: token(f.techUser) },
      payload: { job_id: 'forged', responses: { [f.general.id]: { site_walk: true, pets_children: true } } },
    });
    eq([ok.statusCode, ok.json().job_id], [200, f.job]);
    eq(
      (
        await app.inject({
          method: 'POST',
          url: '/safety/checklists',
          headers: { authorization: token(f.techUser) },
          payload: { name: 'Forged', items: [{ key: 'a', label: 'A' }] },
        })
      ).statusCode,
      403
    );
    const gql = require('../backends/graphql-api/src/domains/crm/safetyResolvers.ts').safetyResolvers;
    await assert.rejects(
      gql.Query.safetyLog(null, { id: ok.json().id }, { authorization: token(f.techUser2) }),
      e => e.extensions.status === 404
    );
    checks++;
    eq((await gql.Query.safetyLog(null, { id: ok.json().id }, { authorization: token(f.techUser) })).id, ok.json().id);
    const { buildSchema, graphql } = require('../backends/graphql-api/node_modules/graphql');
    const schema = buildSchema(require('../backends/graphql-api/src/typeDefs.ts').typeDefs);
    const result = await graphql({
      schema,
      source: `{ safetyRequirements(job_id: "${f.job}") }`,
      rootValue: {
        safetyRequirements: args => gql.Query.safetyRequirements(null, args, { authorization: token(f.techUser) }),
      },
    });
    eq(result.errors, undefined);
    eq(result.data.safetyRequirements.satisfied, true);
    console.log(checks + ' safety transport checks passed');
  } finally {
    await app.close();
    Module._load = load;
    require.extensions['.ts'] = oldTs;
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
}
