import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { connectionOptions } from '../src/db.ts';

test('Supabase: TLS always on and checked, whatever the URL says', () => {
  for (const q of ['', '?sslmode=disable', '?sslmode=require', '?sslmode=no-verify', '?ssl=false&application_name=x']) {
    const o = connectionOptions('postgresql://r.ref:p%40w@aws-0-eu-central-1.pooler.supabase.com:6543/valunivo_core' + q);
    assert.equal(o.ssl?.rejectUnauthorized, true);
    assert.match(new X509Certificate(o.ssl!.ca).subject, /Supabase Root 2021 CA/);
    const u = new URL(o.connectionString);
    assert.equal(u.searchParams.has('sslmode') || u.searchParams.has('ssl'), false);
    assert.equal(decodeURIComponent(u.password), 'p@w');
    assert.equal(u.pathname, '/valunivo_core');
  }
});

test('any other host is passed on untouched', () => {
  for (const c of ['postgresql://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/db?sslmode=require', 'postgres://postgres:dev@127.0.0.1:5433/postgres',
    'postgresql://u:p@x.supabase.com.example.org/db', 'not a url'])
    assert.deepEqual(connectionOptions(c), { connectionString: c });
});
