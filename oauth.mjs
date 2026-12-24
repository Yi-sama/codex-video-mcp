import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {redirectUriMatches} from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import {
  InvalidClientError,InvalidClientMetadataError,InvalidGrantError,InvalidRequestError,
  InvalidScopeError,InvalidTargetError,InvalidTokenError
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {readScope,writeScope} from './endpoint.mjs';

const now=()=>Math.floor(Date.now()/1000);
const opaque=()=>randomBytes(32).toString('base64url');
const digest=value=>createHash('sha256').update(typeof value==='string'?value:'').digest('hex');
const flowLife=600, codeLife=90, accessLife=900, spentLife=30*86400;
// Keep the existing NOT NULL integer timestamps and all grant IDs intact.
const noExpiry=Number.MAX_SAFE_INTEGER;
const loopback=new Set(['127.0.0.1','[::1]','localhost']);
const allScopes=[readScope,writeScope];

function allowedUrl(value) {
  if (typeof value!=='string' || value.length>2048 ||
      /[\s\\#\u0000-\u001f\u007f]/u.test(value) || !URL.canParse(value)) return false;
  const authority=/^https?:\/\/([^/?]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return false;
  const u=new URL(value);
  // Reject loopback aliases that URL normalizes, so only the port may vary.
  if (loopback.has(u.hostname)) return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(authority);
  return u.protocol==='https:' && !u.hostname.includes('*');
}

export function validRedirectUri(uri) {
  if (!allowedUrl(uri)) return false;
  const query=new URL(uri).searchParams;
  return !['code','state','error','error_description','error_uri','iss'].some(key=>query.has(key));
}

function checkScopes(scopes,maximum=allScopes) {
  if (!Array.isArray(scopes) || !scopes.includes(readScope) || scopes.some(s=>!maximum.includes(s))) {
    throw new InvalidScopeError('Request canvas:read and optionally canvas:write.');
  }
  return allScopes.filter(s=>scopes.includes(s)).join(' ');
}

function checkSubject(subject) {
  if (typeof subject!=='string' || !/^[1-9][0-9]{0,19}$/.test(subject)) {
    throw new InvalidRequestError('Invalid account.');
  }
}

// The SDK handles PKCE S256 and authenticates clients before token and revocation calls.
// All decisions, exchanges and rotations use a single synchronous SQLite transaction.
export function createProvider({db,origin,clientSecretKey}) {
  if (!allowedUrl(origin) || origin!==new URL(origin).origin) throw Error('Invalid OAuth origin');
  if (clientSecretKey!==undefined && (!Buffer.isBuffer(clientSecretKey) || clientSecretKey.length<32)) {
    throw Error('Invalid OAuth client secret key');
  }
  const resource=origin+'/mcp';
  function checkResource(value) {
    if (value!==undefined && value?.href!==resource) throw new InvalidTargetError('Invalid canvas resource.');
  }

  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS oauth_config (
      id INTEGER PRIMARY KEY CHECK(id=1), resource TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_clients (
      id TEXT PRIMARY KEY, metadata TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_flows (
      hash TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(id),
      redirect_uri TEXT NOT NULL, state TEXT, scope TEXT NOT NULL, challenge TEXT NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_flows_expiry ON oauth_flows(expires);
    CREATE TABLE IF NOT EXISTS oauth_grants (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, client_id TEXT NOT NULL REFERENCES oauth_clients(id),
      scope TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
      code_hash TEXT UNIQUE, redirect_uri TEXT, challenge TEXT, UNIQUE(subject,client_id)
    );
    CREATE INDEX IF NOT EXISTS oauth_grants_expiry ON oauth_grants(expires);
    CREATE TABLE IF NOT EXISTS oauth_direct (
      grant_id TEXT PRIMARY KEY REFERENCES oauth_grants(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS canvas_paid (
      grant_id TEXT PRIMARY KEY REFERENCES oauth_direct(grant_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('access','refresh','spent')), scope TEXT NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens(grant_id);
    CREATE INDEX IF NOT EXISTS oauth_tokens_expiry ON oauth_tokens(expires);
  `);
  db.prepare('INSERT OR IGNORE INTO oauth_config(id,resource) VALUES(1,?)').run(resource);
  if (db.prepare('SELECT resource FROM oauth_config WHERE id=1').get().resource!==resource) {
    throw Error('OAuth database belongs to a different resource');
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=work(now());
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function pruneExpired(at) {
    db.prepare('DELETE FROM oauth_flows WHERE expires<=?').run(at);
    db.prepare('DELETE FROM oauth_grants WHERE expires<=?').run(at);
    db.prepare('DELETE FROM oauth_tokens WHERE expires<=?').run(at);
  }

  // Upgrade live 30-day grants in place. Only an exchanged code with a current
  // refresh token and a refresh-capable client can become a lasting binding.
  transaction(at=>{
    pruneExpired(at);
    db.prepare(`UPDATE oauth_grants AS g SET expires=?
      WHERE g.code_hash IS NULL AND g.expires>? AND g.expires<?
        AND EXISTS (SELECT 1 FROM oauth_clients c, json_each(c.metadata,'$.grant_types') gt
          WHERE c.id=g.client_id AND gt.value='refresh_token')
        AND EXISTS (SELECT 1 FROM oauth_tokens t
          WHERE t.grant_id=g.id AND t.kind='refresh' AND t.expires>?)`).run(noExpiry,at,noExpiry,at);
    db.prepare(`UPDATE oauth_tokens AS t SET expires=?
      WHERE t.kind='refresh' AND t.expires>? AND t.expires<?
        AND EXISTS (SELECT 1 FROM oauth_grants g
          WHERE g.id=t.grant_id AND g.code_hash IS NULL AND g.expires=?)`).run(noExpiry,at,noExpiry,noExpiry);
  });

  // SDK client authentication compares a plaintext secret. Derive it on demand
  // with a separate, stable deployment key. Never store a secret in metadata.
  function clientInfo(metadata) {
    if (metadata.token_endpoint_auth_method==='client_secret_post') {
      if (!clientSecretKey) throw new InvalidClientError('Client authentication unavailable.');
      metadata.client_secret=createHmac('sha256',clientSecretKey)
        .update('canvas-oauth-client\0'+resource+'\0'+metadata.client_id).digest('base64url');
    }
    return metadata;
  }
  const clientsStore={
    getClient(id) {
      const row=db.prepare('SELECT metadata FROM oauth_clients WHERE id=?').get(id);
      return row && clientInfo(JSON.parse(row.metadata));
    },
    registerClient(input) {
      const {redirect_uris:uris,grant_types:grants=['authorization_code','refresh_token'],
        response_types:responses=['code']}=input;
      const method=input.token_endpoint_auth_method??(clientSecretKey?'client_secret_post':'none');
      const name=input.client_name?.trim() || 'MCP client';
      if (!Array.isArray(uris) || !uris.length || uris.length>16 || !uris.every(validRedirectUri) ||
          (method!=='none' && !(method==='client_secret_post' && clientSecretKey)) ||
          !grants.includes('authorization_code') || grants.some(g=>!['authorization_code','refresh_token'].includes(g)) ||
          responses.length!==1 || responses[0]!=='code' ||
          name.length>128 || /[\p{Cc}\p{Cf}]/u.test(name)) {
        throw new InvalidClientMetadataError('Invalid OAuth client metadata or callback.');
      }
      const metadata={
        client_id:input.client_id??randomUUID(),client_id_issued_at:now(),client_name:name,
        redirect_uris:uris,token_endpoint_auth_method:method,grant_types:grants,response_types:responses,
        scope:checkScopes(input.scope===undefined?allScopes:input.scope.split(' ')),
        ...(method==='client_secret_post'?{client_secret_expires_at:input.client_secret_expires_at??0}:{})
      };
      db.prepare('INSERT INTO oauth_clients(id,metadata) VALUES(?,?)').run(metadata.client_id,JSON.stringify(metadata));
      return clientInfo(metadata);
    }
  };

  function flowRow(flow,at) {
    return db.prepare('SELECT * FROM oauth_flows WHERE hash=? AND expires>?').get(digest(flow),at);
  }
  function grantForCode(client,code,at) {
    const grant=db.prepare('SELECT * FROM oauth_grants WHERE code_hash=? AND client_id=? AND expires>?')
      .get(digest(code),client.client_id,at);
    if (!grant) throw new InvalidGrantError('Invalid or expired authorization code.');
    return grant;
  }
  function issue(client,grant,scope,at) {
    const insert=db.prepare('INSERT INTO oauth_tokens(hash,grant_id,kind,scope,expires) VALUES(?,?,?,?,?)');
    const access=opaque(), expires=Math.min(at+accessLife,grant.expires);
    insert.run(digest(access),grant.id,'access',scope,expires);
    const tokens={access_token:access,expires_in:expires-at,token_type:'Bearer',scope};
    if (client.grant_types.includes('refresh_token')) {
      tokens.refresh_token=opaque();
      insert.run(digest(tokens.refresh_token),grant.id,'refresh',grant.scope,grant.expires);
    }
    return tokens;
  }

  return {
    clientsStore,
    async authorize(client,{scopes,redirectUri,resource:target,state,codeChallenge},res) {
      if (!validRedirectUri(redirectUri) || !client.redirect_uris.some(uri=>redirectUriMatches(redirectUri,uri))) {
        // Never let the SDK's error-redirect handler use a rejected URI.
        return res.status(400).json({error:'invalid_request'});
      }
      checkResource(target);
      const maximum=client.scope.split(' ');
      const scope=checkScopes(scopes?.length?scopes:maximum,maximum);
      if (typeof codeChallenge!=='string' || !/^[\w-]{43}$/.test(codeChallenge) ||
          (state!==undefined && (typeof state!=='string' || state.length>2048))) {
        throw new InvalidRequestError('Invalid PKCE challenge or state.');
      }
      const flow=opaque();
      transaction(at=>{
        pruneExpired(at);
        db.prepare(`INSERT INTO oauth_flows(hash,client_id,redirect_uri,state,scope,challenge,expires)
                    VALUES(?,?,?,?,?,?,?)`)
          .run(digest(flow),client.client_id,redirectUri,state??null,scope,codeChallenge,at+flowLife);
      });
      res.redirect(303,origin+'/canvas-oauth/consent?flow='+flow);
    },
    pending(flow) {
      const row=flowRow(flow,now());
      if (!row) return null;
      return {clientId:row.client_id,clientName:clientsStore.getClient(row.client_id).client_name,
        redirectUri:row.redirect_uri,scopes:row.scope.split(' ')};
    },
    decide(flow,subject,choice,mode='confirm',generation=false) {
      checkSubject(subject);
      if (generation && (choice!=='write'||mode!=='direct')) throw new InvalidRequestError('Invalid generation permission.');
      if (!['confirm','direct'].includes(mode)) throw new InvalidRequestError('Invalid mode.');
      return transaction(at=>{
        const row=flowRow(flow,at);
        if (!row || !['deny','read','write'].includes(choice)) throw new InvalidRequestError('Invalid consent.');
        db.prepare('DELETE FROM oauth_flows WHERE hash=?').run(row.hash);
        const url=new URL(row.redirect_uri);
        if (row.state!==null) url.searchParams.set('state',row.state);
        if (choice==='deny') {
          url.searchParams.set('error','access_denied');
        } else {
          const scope=checkScopes(choice==='read'?[readScope]:allScopes,row.scope.split(' '));
          const code=opaque(),id=randomUUID();
          db.prepare('DELETE FROM oauth_grants WHERE subject=? AND client_id=?').run(subject,row.client_id);
          db.prepare(`INSERT INTO oauth_grants(id,subject,client_id,scope,created,expires,code_hash,redirect_uri,challenge)
                      VALUES(?,?,?,?,?,?,?,?,?)`)
            .run(id,subject,row.client_id,scope,at,at+codeLife,digest(code),row.redirect_uri,row.challenge);
          if (mode==='direct') db.prepare('INSERT INTO oauth_direct VALUES(?)').run(id);
          if (generation) db.prepare('INSERT INTO canvas_paid VALUES(?)').run(id);
          url.searchParams.set('code',code);
        }
        return url.href;
      });
    },
    async challengeForAuthorizationCode(client,code) {
      return grantForCode(client,code,now()).challenge;
    },
    async exchangeAuthorizationCode(client,code,_verifier,redirectUri,target) {
      checkResource(target);
      return transaction(at=>{
        const grant=grantForCode(client,code,at);
        const bound=redirectUri===undefined && client.redirect_uris.length===1 ?
          client.redirect_uris[0] : redirectUri;
        if (bound!==grant.redirect_uri) throw new InvalidGrantError('Incorrect redirect URI.');
        grant.expires=client.grant_types.includes('refresh_token')?noExpiry:at+accessLife;
        db.prepare('UPDATE oauth_grants SET code_hash=NULL,challenge=NULL,redirect_uri=NULL,expires=? WHERE id=?')
          .run(grant.expires,grant.id);
        return issue(client,grant,grant.scope,at);
      });
    },
    async exchangeRefreshToken(client,token,scopes,target) {
      checkResource(target);
      const tokens=transaction(at=>{
        const hash=digest(token);
        const grant=db.prepare(`SELECT g.*,t.kind FROM oauth_tokens t JOIN oauth_grants g ON g.id=t.grant_id
          WHERE t.hash=? AND t.kind IN ('refresh','spent') AND g.client_id=? AND g.expires>? AND t.expires>?`)
          .get(hash,client.client_id,at,at);
        if (!grant) return null;
        // Commit revocation before reporting reuse of a rotated refresh token.
        if (grant.kind==='spent') {
          db.prepare('DELETE FROM oauth_grants WHERE id=?').run(grant.id);
          return null;
        }
        const scope=scopes===undefined?grant.scope:checkScopes(scopes,grant.scope.split(' '));
        // A client may refresh for years without starting another consent flow.
        pruneExpired(at);
        db.prepare("UPDATE oauth_tokens SET kind='spent',expires=? WHERE hash=?").run(at+spentLife,hash);
        return issue(client,grant,scope,at);
      });
      if (!tokens) throw new InvalidGrantError('Invalid or expired refresh token.');
      return tokens;
    },
    async verifyAccessToken(token) {
      const at=now();
      const row=db.prepare(`SELECT g.id,g.subject,g.client_id,t.scope,t.expires
        FROM oauth_tokens t JOIN oauth_grants g ON g.id=t.grant_id
        WHERE t.hash=? AND t.kind='access' AND t.expires>? AND g.expires>?`).get(digest(token),at,at);
      if (!row) throw new InvalidTokenError('Invalid or expired access token.');
      return {token,clientId:row.client_id,expiresAt:row.expires,resource:new URL(resource),
        scopes:row.scope.split(' '),extra:{subject:row.subject,grantId:row.id}};
    },
    async revokeToken(client,{token}) {
      db.prepare(`DELETE FROM oauth_grants WHERE client_id=? AND id=(
        SELECT grant_id FROM oauth_tokens WHERE hash=? AND kind IN ('access','refresh') AND expires>?)`)
        .run(client.client_id,digest(token),now());
    },
    grants(subject) {
      checkSubject(subject);
      return db.prepare(`SELECT g.id,g.client_id AS clientId,g.scope,g.created AS createdAt,
        CASE WHEN d.grant_id IS NULL THEN 'confirm' ELSE 'direct' END AS mode,
        json_extract(c.metadata,'$.client_name') AS clientName
        FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id
        LEFT JOIN oauth_direct d ON d.grant_id=g.id
        WHERE g.subject=? AND g.expires>? ORDER BY g.created DESC`).all(subject,now())
        .map(({scope,...grant})=>({...grant,scopes:scope.split(' ')}));
    },
    enableDirect(subject,id) {
      checkSubject(subject);
      return db.prepare(`INSERT OR IGNORE INTO oauth_direct(grant_id)
        SELECT id FROM oauth_grants WHERE subject=? AND id=? AND code_hash IS NULL AND expires>?`)
        .run(subject,id,now()).changes===1;
    },
    direct(subject,id,clientId) {
      return typeof subject==='string' && typeof id==='string' && typeof clientId==='string' &&
        !!db.prepare(`SELECT 1 FROM oauth_direct d JOIN oauth_grants g ON d.grant_id=g.id
          WHERE g.subject=? AND g.id=? AND g.client_id=? AND g.code_hash IS NULL AND g.expires>?`)
          .get(subject,id,clientId,now());
    },
    setGeneration(subject,id,allow) {
      checkSubject(subject);
      return transaction(at=>{
        const g=db.prepare(`SELECT g.scope FROM oauth_grants g JOIN oauth_direct d ON g.id=d.grant_id
          WHERE g.id=? AND g.subject=? AND g.code_hash IS NULL AND g.expires>?`).get(id,subject,at);
        if (!g?.scope.split(' ').includes(writeScope) || typeof allow!=='boolean') return false;
        if (allow) db.prepare('INSERT OR IGNORE INTO canvas_paid VALUES(?)').run(id);
        else db.prepare('DELETE FROM canvas_paid WHERE grant_id=?').run(id);
        return true;
      });
    },
    paid(subject,id,clientId) {
      return !!db.prepare(`SELECT 1 FROM canvas_paid p JOIN oauth_grants g ON p.grant_id=g.id
        WHERE g.subject=? AND g.id=? AND g.client_id=? AND g.code_hash IS NULL AND g.expires>?
        AND instr(' '||g.scope||' ', ' canvas:write ')>0`).get(subject,id,clientId,now());
    },
    revokeGrant(subject,id) {
      checkSubject(subject);
      return db.prepare('DELETE FROM oauth_grants WHERE subject=? AND id=?').run(subject,id).changes===1;
    },
    active(subject,grantId,clientId) {
      return typeof subject==='string' && typeof grantId==='string' && typeof clientId==='string' &&
        !!db.prepare('SELECT 1 FROM oauth_grants WHERE subject=? AND id=? AND client_id=? AND expires>?')
          .get(subject,grantId,clientId,now());
    }
  };
}
