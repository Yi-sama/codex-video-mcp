import test from 'node:test';
import assert from 'node:assert/strict';
import {serverConfig} from '../config.mjs';
import {tmpdir} from 'node:os';

const env={CANVAS_ORIGIN:'https://canvas.example',CANVAS_STATE_DIR:tmpdir(),
  CANVAS_PORT:'4100',STUDIO_CONTEXT_PORT:'4101',STUDIO_STORAGE_PORT:'4102',STUDIO_DELEGATION_SOCKET:tmpdir()+'/studio.sock'};
test('the server takes its origin, private state path and ports from the deployment',()=>{
  assert.deepEqual(serverConfig(env),{origin:env.CANVAS_ORIGIN,state:tmpdir(),
    listenPort:4100,contextPort:4101,storagePort:4102,delegationSocket:env.STUDIO_DELEGATION_SOCKET});
});
test('missing or malformed deployment settings fail before startup',()=>{
  for(const key of Object.keys(env))assert.throws(()=>serverConfig({...env,[key]:undefined}));
  for(const override of [{CANVAS_ORIGIN:'http://canvas.example'},{CANVAS_ORIGIN:'https://canvas.example/mcp'},
    {CANVAS_STATE_DIR:'relative'},{STUDIO_DELEGATION_SOCKET:'relative'},{STUDIO_CONTEXT_PORT:'0'},{STUDIO_STORAGE_PORT:'65536'},
    {STUDIO_CONTEXT_PORT:'4101/path'},{CANVAS_PORT:'4102'}]) {
    assert.throws(()=>serverConfig({...env,...override}));
  }
});
