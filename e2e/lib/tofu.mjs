/**
 * OpenTofu state and output readers. The env root is generated into the temp project; the
 * generated deploy.auto.tfvars.json supplies the plan shape, and the harness's
 * e2e.auto.tfvars.json supplies the operator inputs.
 */

import { join } from 'node:path';
import process from 'node:process';
import { runChecked } from './process.mjs';

/** The OpenTofu binary OpenTofu-driven steps and `aid infra` both use. */
export function tofuBinary() {
  return process.env.AID_TOFU ?? 'tofu';
}

/** @param {string} projectDir */
export function envRootDir(projectDir) {
  return join(projectDir, 'infra', 'envs', 'dev');
}

/**
 * Environment for OpenTofu and `aid infra` against Floci: the provider reaches the
 * emulator through the standard AWS SDK endpoint override, with dummy environment
 * credentials so no real account or credential chain is touched.
 *
 * @param {any} state
 */
export function tofuEnv(state) {
  return {
    AWS_ENDPOINT_URL: `http://127.0.0.1:${state.apiPort}`,
    AWS_REGION: 'us-east-1',
    AWS_DEFAULT_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    AWS_EC2_METADATA_DISABLED: 'true',
    AID_TOFU: tofuBinary(),
  };
}

/**
 * Flatten the state JSON into one attributes object per resource instance.
 *
 * `tofu state pull` emits the v4 flat layout: each resource has a `module` name and an
 * `instances` array, so counted and for_each resources appear as several instances.
 *
 * @param {any} state
 */
export function flattenState(state) {
  const entries = [];
  for (const resource of state.resources ?? []) {
    if (resource.mode !== 'managed') continue;
    for (const instance of resource.instances ?? []) {
      entries.push({
        module: resource.module ?? '',
        type: resource.type,
        name: resource.name,
        index: instance.index_key ?? instance.index ?? null,
        address: [
          resource.module,
          `${resource.type}.${resource.name}`,
          instance.index_key === undefined ? '' : `[${JSON.stringify(instance.index_key)}]`,
        ]
          .filter(Boolean)
          .join('.'),
        values: instance.attributes,
      });
    }
  }
  return entries;
}

/** @param {string} tofu @param {string} projectDir @param {Record<string, string | undefined>} env */
export function readOutputs(tofu, projectDir, env) {
  const result = runChecked(tofu, ['output', '-json'], {
    cwd: envRootDir(projectDir),
    env,
    label: 'tofu output',
  });
  const parsed = JSON.parse(result.stdout);
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const [name, entry] of Object.entries(parsed)) {
    values[name] = /** @type {{ value?: unknown }} */ (entry).value;
  }
  return values;
}

/** @param {string} tofu @param {string} projectDir @param {Record<string, string | undefined>} env */
export function readState(tofu, projectDir, env) {
  const result = runChecked(tofu, ['state', 'pull'], {
    cwd: envRootDir(projectDir),
    env,
    label: 'tofu state pull',
  });
  return JSON.parse(result.stdout);
}

/**
 * @param {ReturnType<typeof flattenState>} entries
 * @param {string} type
 * @param {string} [name]
 */
export function resourcesOf(entries, type, name) {
  return entries.filter(
    (entry) => entry.type === type && (name === undefined || entry.name === name),
  );
}
