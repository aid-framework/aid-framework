#!/usr/bin/env node
/**
 * End-to-end verification for a deployed cloud scenario.
 *
 * The workflow (`.github/workflows/e2e-aws.yml`) generates and builds the app, starts
 * the mock cloud, and runs `aid infra plan` / `aid infra apply`; this script is the
 * assertion suite. It reads the run workspace and deployment metadata from environment
 * variables set by the workflow and checks:
 *   - the provisioned AWS resources in OpenTofu state;
 *   - the live ECS service, running task, healthy ALB target and CloudWatch logs;
 *   - the deployed app through its generated ALB: guardrails, auth/OIDC, tool policy,
 *     persistence and secret hygiene, as defined by the scenario module.
 *
 * Usage: node e2e/verify.mjs --scenario standard|enterprise
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { log, require } from './lib/assert.mjs';
import { imageConfig, psql } from './lib/docker.mjs';
import { createFlociClient } from './lib/floci.mjs';
import { albCall, mockCall } from './lib/http.mjs';
import { createJwtFixture } from './lib/jwt.mjs';
import {
  flattenState,
  readOutputs,
  readState,
  resourcesOf,
  tofuBinary,
  tofuEnv,
} from './lib/tofu.mjs';
import enterpriseScenario from './scenarios/enterprise/scenario.mjs';
import standardScenario from './scenarios/standard/scenario.mjs';

const SCENARIOS = new Map([
  ['standard', standardScenario],
  ['enterprise', enterpriseScenario],
]);

function scenarioArg(argv) {
  let name;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--scenario') {
      name = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--scenario=')) {
      name = arg.slice('--scenario='.length);
    } else if (!arg.startsWith('-')) {
      name ??= arg;
    }
  }
  name ??= process.env.SCENARIO;
  require(name !==
    undefined, `--scenario <name> is required; expected one of ${[...SCENARIOS.keys()].join(', ')}`);
  const scenario = SCENARIOS.get(name);
  require(scenario !==
    undefined, `unknown scenario ${name}; expected one of ${[...SCENARIOS.keys()].join(', ')}`);
  return scenario;
}

function requiredEnv(name) {
  const value = process.env[name];
  require(typeof value === 'string' && value !== '', `${name} is not set`);
  return value;
}

function readText(path) {
  return readFileSync(path, 'utf8');
}

const scenario = scenarioArg(process.argv.slice(2));
const workDir = requiredEnv('AID_E2E_WORKDIR');
const projectDir = process.env.PROJECT_DIR ?? join(workDir, 'project');
const imageTag = requiredEnv('IMAGE_TAG');
const apiPort = Number(requiredEnv('API_PORT'));
const albPort = Number(requiredEnv('ALB_PORT'));
const mockPort = Number(requiredEnv('MOCK_PORT'));
const vpcCidr = requiredEnv('VPC_CIDR');
const networkSubnet = readText(join(workDir, 'network-subnet')).trim();
const caPath = join(workDir, 'certs', 'ca.crt');
const keyDir = join(workDir, 'keys');
const secretNames = [...scenario.secretNames].sort();

const secretValues = Object.fromEntries(
  secretNames.map((name) => [name, readText(join(workDir, 'secrets', name)).trim()]),
);
const secretArns = JSON.parse(readText(join(workDir, 'secret-arns.json')));

const stateForTofu = { apiPort };
const tofu = tofuBinary();
const tofuVariables = {
  ...process.env,
  ...tofuEnv(stateForTofu),
};
const outputs = readOutputs(tofu, projectDir, tofuVariables);
const stateDocument = readState(tofu, projectDir, tofuVariables);
const stateEntries = flattenState(stateDocument);
const endpoint = outputs.container_endpoint;
require(typeof endpoint === 'string' &&
  endpoint.startsWith(
    'http://',
  ), `unexpected container_endpoint output: ${JSON.stringify(endpoint)}`);
const lbHost = new URL(endpoint).hostname;
require(lbHost.endsWith(
  '.elb.localhost.floci.io',
), `unexpected Floci load balancer hostname: ${lbHost}`);
const generatedTfvars = JSON.parse(
  readText(join(projectDir, 'infra', 'generated', 'deploy.auto.tfvars.json')),
);
for (const name of secretNames) {
  require(typeof secretArns[name] ===
    'string', `secret ${name} was not created in Floci: ${JSON.stringify(Object.keys(secretArns))}`);
}
const serviceLogGroup = resourcesOf(stateEntries, 'aws_cloudwatch_log_group', 'service')[0];
require(serviceLogGroup !== undefined, 'service CloudWatch log group is missing from state');

const jwt = createJwtFixture({
  issuer: 'https://login.example.com',
  audience: 'aid-base',
  kid: 'aid-e2e-key-1',
  keyDir,
});
const caPem = readText(caPath);
const mockTarget = { mockPort, caPem };
const target = { albPort, lbHost };
const flociClient = createFlociClient(apiPort);
const ctx = {
  scenario,
  workDir,
  projectDir,
  suffix: '',
  runSlug: `aid-e2e-${scenario.name}`,
  network: { name: `aid-e2e-${scenario.name}`, subnet: networkSubnet },
  networkSubnet,
  vpcCidr,
  endpoint,
  lbHost,
  albPort,
  apiPort,
  mockPort,
  caPem,
  jwt,
  secretValues,
  secretNames,
  secretArns,
  imageTag,
  imageConfig: imageConfig(imageTag),
  projectName: generatedTfvars.project.name,
  projectNamespace: generatedTfvars.project.namespace,
  logGroupName: serviceLogGroup.values.name,
  outputs,
  stateEntries,
  floci: flociClient,
  alb(path, options) {
    return albCall(target, path, options);
  },
  mockStats() {
    return mockCall(mockTarget, '/_e2e/stats').then((reply) => {
      require(reply.status === 200, `mock stats returned ${reply.status}: ${reply.text}`);
      return reply.json;
    });
  },
  resetMock() {
    return mockCall(mockTarget, '/_e2e/reset', { method: 'POST' }).then((reply) => {
      require(reply.status === 200, `mock reset returned ${reply.status}: ${reply.text}`);
    });
  },
  psql(sql) {
    require(scenario.hasDatabase, 'this scenario has no Postgres container');
    return psql(`aid-e2e-${scenario.name}-postgres`, sql);
  },
};

await scenario.checks(ctx);
log(`\n${scenario.name}: PASS`);
