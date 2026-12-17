/**
 * Floci control-plane reads over its unsigned local endpoint.
 *
 * Floci accepts AWS JSON and Query requests without SigV4, so the harness needs neither
 * the AWS CLI nor a signing library. The checks here assert the provisioned runtime:
 * ECS services and tasks, ELBv2 target health, and CloudWatch Logs.
 */

import { httpJson } from './http.mjs';

/** @param {string} xml @param {string} tag */
function xmlValues(xml, tag) {
  const pattern = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g');
  return [...xml.matchAll(pattern)].map((match) => match[1]);
}

/** @param {string} xml */
function parseTargetHealth(xml) {
  const members = [...xml.matchAll(/<member>([\s\S]*?)<\/member>/g)].map((match) => match[1]);
  return members.map((member) => ({
    id: xmlValues(member, 'Id')[0] ?? '',
    port: Number(xmlValues(member, 'Port')[0] ?? '0'),
    state: xmlValues(member, 'State')[0] ?? '',
    reason: xmlValues(member, 'Reason')[0] ?? '',
  }));
}

/** @param {number} apiPort */
export function createFlociClient(apiPort) {
  /**
   * @param {string} target
   * @param {Record<string, unknown>} payload
   */
  async function awsJson(target, payload) {
    const reply = await httpJson({
      port: apiPort,
      path: '/',
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': target,
      },
      body: payload,
    });
    if (reply.status !== 200) {
      throw new Error(`Floci ${target} returned ${reply.status}: ${reply.text.slice(0, 500)}`);
    }
    if (reply.json !== null) return reply.json;
    return reply.text;
  }

  /**
   * @param {string} action
   * @param {Record<string, string>} params
   */
  async function query(action, params) {
    const form = new URLSearchParams({ Action: action, Version: '2015-12-01', ...params });
    const reply = await httpJson({
      port: apiPort,
      path: '/',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (reply.status !== 200) {
      throw new Error(`Floci ${action} returned ${reply.status}: ${reply.text.slice(0, 500)}`);
    }
    return reply.text;
  }

  return {
    awsJson,
    query,

    /** @param {string} cluster @param {string[]} services */
    describeServices(cluster, services) {
      return awsJson('AmazonEC2ContainerServiceV20141113.DescribeServices', {
        cluster,
        services,
      });
    },

    /**
     * Create a Secrets Manager secret and return Floci's response, whose ARN is what a
     * task definition resolves at launch.
     *
     * @param {string} name
     * @param {string} secretString
     */
    createSecret(name, secretString) {
      return awsJson('secretsmanager.CreateSecret', { Name: name, SecretString: secretString });
    },

    /** @param {string} cluster @param {string} serviceName */
    listTasks(cluster, serviceName) {
      return awsJson('AmazonEC2ContainerServiceV20141113.ListTasks', {
        cluster,
        serviceName,
      });
    },

    /** @param {string} cluster @param {string[]} tasks */
    describeTasks(cluster, tasks) {
      return awsJson('AmazonEC2ContainerServiceV20141113.DescribeTasks', {
        cluster,
        tasks,
      });
    },

    /** @param {string} taskDefinition */
    describeTaskDefinition(taskDefinition) {
      return awsJson('AmazonEC2ContainerServiceV20141113.DescribeTaskDefinition', {
        taskDefinition,
      });
    },

    /** @param {string} targetGroupArn */
    async describeTargetHealth(targetGroupArn) {
      const xml = await query('DescribeTargetHealth', { TargetGroupArn: targetGroupArn });
      return parseTargetHealth(xml);
    },

    /** @param {string} prefix */
    describeLogGroups(prefix) {
      return awsJson('Logs_20140328.DescribeLogGroups', { logGroupNamePrefix: prefix });
    },

    /** @param {string} logGroupName @param {string} [prefix] */
    describeLogStreams(logGroupName, prefix) {
      return awsJson('Logs_20140328.DescribeLogStreams', {
        logGroupName,
        ...(prefix === undefined ? {} : { logStreamNamePrefix: prefix }),
      });
    },

    /** @param {string} logGroupName @param {string} logStreamName @param {number} [limit] */
    getLogEvents(logGroupName, logStreamName, limit = 200) {
      return awsJson('Logs_20140328.GetLogEvents', {
        logGroupName,
        logStreamName,
        limit,
        startFromHead: true,
      });
    },
  };
}
