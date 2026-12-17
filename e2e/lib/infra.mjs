/**
 * Shared infrastructure assertions for both AWS scenarios.
 *
 * Structure is read from the applied OpenTofu state (which proves the module rendered
 * the controls the profile asks for) and from Floci's live ECS/ELBv2/Logs control plane
 * (which proves the service and task are actually running behind a healthy target).
 *
 * Floci deliberately does not enforce ALB scheme, security-group filtering, VPC routing
 * or NAT, so those are asserted structurally here; the application-level checks exercise
 * the real data path and authentication.
 */

import { pass, require, requireEqual, section, waitFor } from './assert.mjs';
import { resourcesOf } from './tofu.mjs';

/**
 * @param {any} entry
 * @param {string} type
 * @param {string} [name]
 */
function single(entries, type, name) {
  const found = resourcesOf(entries, type, name);
  require(found.length === 1, `expected one ${type}${name ? ` ${name}` : ''}, got ${found.length}`);
  return found[0];
}

/**
 * @param {ReturnType<typeof import('./tofu.mjs').flattenState>} entries
 * @param {string} type
 * @param {string} [name]
 */
function rules(entries, type, name) {
  return resourcesOf(entries, type, name).map((entry) => entry.values);
}

/** @param {any} ctx */
export function assertProvisionedInfra(ctx) {
  section('Provisioned AWS infrastructure (OpenTofu state)');
  const entries = ctx.stateEntries;
  const scenario = ctx.scenario;

  const vpc = single(entries, 'aws_vpc', 'this').values;
  requireEqual(vpc.cidr_block, ctx.vpcCidr, 'VPC CIDR');
  requireEqual(resourcesOf(entries, 'aws_internet_gateway', 'this').length, 1, 'one IGW');
  requireEqual(resourcesOf(entries, 'aws_eip', 'nat').length, 1, 'one EIP');
  requireEqual(resourcesOf(entries, 'aws_nat_gateway', 'this').length, 1, 'one NAT gateway');
  const publicSubnets = resourcesOf(entries, 'aws_subnet', 'public');
  const privateSubnets = resourcesOf(entries, 'aws_subnet', 'private');
  requireEqual(publicSubnets.length, 2, 'two public subnets');
  requireEqual(privateSubnets.length, 2, 'two private subnets');
  for (const subnet of [...publicSubnets, ...privateSubnets]) {
    require(typeof subnet.values.cidr_block === 'string' &&
      subnet.values.cidr_block.includes('/'), `subnet ${subnet.address} has no CIDR`);
  }

  const lb = single(entries, 'aws_lb', 'this').values;
  requireEqual(lb.internal, scenario.internal, 'ALB internal flag');
  requireEqual(lb.load_balancer_type, 'application', 'ALB type');
  const listener = single(entries, 'aws_lb_listener', 'http').values;
  requireEqual(listener.port, 80, 'ALB listener port');
  requireEqual(listener.protocol, 'HTTP', 'ALB listener protocol');

  const rulePaths = resourcesOf(entries, 'aws_lb_listener_rule', 'path').flatMap((entry) =>
    (entry.values.condition ?? []).flatMap((condition) =>
      (condition.path_pattern ?? []).flatMap((pattern) => pattern.values ?? []),
    ),
  );
  require(rulePaths.includes(
    '/respond',
  ), `ALB rules missing /respond: ${JSON.stringify(rulePaths)}`);
  if (scenario.hasAgents) {
    require(rulePaths.includes(
      '/agents/*',
    ), `ALB rules missing /agents/*: ${JSON.stringify(rulePaths)}`);
  } else {
    require(!rulePaths.includes(
      '/agents/*',
    ), `ALB rules claimed /agents/* on a project without agents: ${JSON.stringify(rulePaths)}`);
  }

  const targetGroup = single(entries, 'aws_lb_target_group', 'service').values;
  requireEqual(targetGroup.target_type, 'ip', 'target group type');
  requireEqual(targetGroup.port, 8080, 'target group port');
  requireEqual(targetGroup.protocol, 'HTTP', 'target group protocol');
  requireEqual(targetGroup.health_check?.[0]?.path, '/healthz', 'target group health check path');
  requireEqual(targetGroup.health_check?.[0]?.matcher, '200-499', 'target group health matcher');

  const cluster = single(entries, 'aws_ecs_cluster', 'this').values;
  require(typeof cluster.arn === 'string' && cluster.arn.includes(':cluster/'), 'ECS cluster ARN');
  const service = single(entries, 'aws_ecs_service', 'service');
  requireEqual(service.values.launch_type, 'FARGATE', 'ECS launch type');
  requireEqual(service.values.desired_count, 1, 'ECS desired count');
  requireEqual(service.values.load_balancer?.[0]?.container_port, 8080, 'service target port');

  const taskDefinition = single(entries, 'aws_ecs_task_definition', 'service').values;
  requireEqual(taskDefinition.network_mode, 'awsvpc', 'task network mode');
  requireEqual(taskDefinition.cpu, '512', 'task CPU');
  requireEqual(taskDefinition.memory, '1024', 'task memory');
  require((taskDefinition.requires_compatibilities ?? []).includes(
    'FARGATE',
  ), 'task definition must require FARGATE');
  const containers = JSON.parse(taskDefinition.container_definitions);
  requireEqual(containers.length, 1, 'one container definition');
  const container = containers[0];
  requireEqual(container.name, 'app', 'container name');
  requireEqual(container.image, ctx.imageTag, 'container image');
  requireEqual(container.portMappings?.[0]?.containerPort, 8080, 'container port');
  requireEqual(container.logConfiguration?.logDriver, 'awslogs', 'container log driver');
  requireEqual(
    container.logConfiguration?.options?.['awslogs-group'],
    ctx.logGroupName,
    'awslogs group',
  );

  const literalEnv = Object.fromEntries(
    (container.environment ?? []).map((entry) => [entry.name, entry.value]),
  );
  requireEqual(literalEnv.SSL_CERT_FILE, '/srv/app/e2e-ca.pem', 'test CA path in task environment');

  const secretRefs = Object.fromEntries(
    (container.secrets ?? []).map((entry) => [entry.name, entry.valueFrom]),
  );
  for (const name of ctx.secretNames) {
    require(secretRefs[name] ===
      ctx.secretArns[
        name
      ], `task definition secret ${name} points at ${secretRefs[name] ?? 'nothing'}, expected ${ctx.secretArns[name]}`);
  }
  requireEqual(Object.keys(secretRefs).length, ctx.secretNames.length, 'secret reference count');
  const taskDefinitionJson = JSON.stringify(taskDefinition);
  for (const [name, value] of Object.entries(ctx.secretValues)) {
    require(!taskDefinitionJson.includes(
      value,
    ), `secret value for ${name} leaked into the task definition`);
  }
  pass(
    `task definition ${taskDefinition.arn}: 1 Fargate/awsvpc container, ${ctx.secretNames.length} secret ARN(s), CA literal, no secret values`,
  );

  const logGroup = single(entries, 'aws_cloudwatch_log_group', 'service').values;
  requireEqual(logGroup.name, ctx.logGroupName, 'service log group name');
  requireEqual(logGroup.retention_in_days, 30, 'service log group retention');
  requireEqual(resourcesOf(entries, 'aws_iam_role', 'execution').length, 1, 'execution role');
  requireEqual(resourcesOf(entries, 'aws_iam_role', 'task').length, 1, 'task role');
  requireEqual(
    resourcesOf(entries, 'aws_iam_role_policy_attachment', 'execution').length,
    1,
    'execution role policy attachment',
  );
  require(resourcesOf(entries, 'aws_iam_role_policy', 'secrets').length ===
    1, 'execution secret-read policy missing');
  pass('IAM roles, CloudWatch log group (30d), ECS service and ALB wiring are present');

  const albSecurityGroup = single(entries, 'aws_security_group', 'alb').values;
  const taskSecurityGroup = single(entries, 'aws_security_group', 'task').values;
  const albHttp = rules(entries, 'aws_vpc_security_group_ingress_rule', 'alb_http');
  const albInternal = rules(entries, 'aws_vpc_security_group_ingress_rule', 'alb_http_internal');
  if (scenario.internal) {
    requireEqual(albHttp.length, 0, 'public ALB ingress rules on internal ALB');
    require(albInternal.length >= 1, 'internal ALB must admit declared ranges');
    for (const rule of albInternal) {
      require((scenario.internalAllowFrom ?? []).includes(
        rule.cidr_ipv4,
      ), `internal ALB admits unexpected CIDR ${rule.cidr_ipv4}`);
      requireEqual(rule.from_port, 80, 'internal ALB ingress port');
      requireEqual(rule.to_port, 80, 'internal ALB ingress port');
    }
    pass('internal ALB admits only declared CIDRs on port 80');
  } else {
    requireEqual(albHttp.length, 1, 'public ALB ingress rule count');
    requireEqual(albHttp[0].cidr_ipv4, '0.0.0.0/0', 'public ALB ingress CIDR');
    requireEqual(albHttp[0].from_port, 80, 'public ALB ingress port');
    requireEqual(albInternal.length, 0, 'internal rules on public ALB');
    pass('public ALB admits HTTP/80 from 0.0.0.0/0');
  }

  const taskFromAlb = rules(entries, 'aws_vpc_security_group_ingress_rule', 'task_from_alb');
  requireEqual(taskFromAlb.length, 1, 'task ingress rule count');
  requireEqual(
    taskFromAlb[0].referenced_security_group_id,
    albSecurityGroup.id,
    'task ingress source SG',
  );
  requireEqual(taskFromAlb[0].security_group_id, taskSecurityGroup.id, 'task ingress target SG');
  requireEqual(taskFromAlb[0].from_port, 8080, 'task ingress port');
  requireEqual(taskFromAlb[0].ip_protocol, 'tcp', 'task ingress protocol');

  const taskAll = rules(entries, 'aws_vpc_security_group_egress_rule', 'task');
  const taskHttps = rules(entries, 'aws_vpc_security_group_egress_rule', 'task_https');
  const taskDnsUdp = rules(entries, 'aws_vpc_security_group_egress_rule', 'task_dns_udp');
  const taskDnsTcp = rules(entries, 'aws_vpc_security_group_egress_rule', 'task_dns_tcp');
  const taskPrivate = rules(entries, 'aws_vpc_security_group_egress_rule', 'task_private');
  if (scenario.egressDeclaredOnly) {
    requireEqual(taskAll.length, 0, 'unrestricted task egress rule on declared-only service');
    requireEqual(taskHttps.length, 1, 'HTTPS egress rule count');
    requireEqual(taskHttps[0].from_port, 443, 'HTTPS egress port');
    requireEqual(taskHttps[0].to_port, 443, 'HTTPS egress port');
    requireEqual(taskHttps[0].ip_protocol, 'tcp', 'HTTPS egress protocol');
    requireEqual(taskDnsUdp.length, 1, 'DNS UDP egress rule count');
    requireEqual(taskDnsUdp[0].from_port, 53, 'DNS UDP port');
    requireEqual(taskDnsTcp.length, 1, 'DNS TCP egress rule count');
    requireEqual(taskDnsTcp[0].from_port, 53, 'DNS TCP port');
    const privateCidrs = taskPrivate.map((rule) => rule.cidr_ipv4);
    require(privateCidrs.includes(
      ctx.networkSubnet,
    ), `declared-only egress must admit the emulated database subnet ${ctx.networkSubnet}: ${JSON.stringify(privateCidrs)}`);
    pass(
      'declared-only egress: HTTPS/443, DNS/53 and declared private CIDRs; no 0.0.0.0/0 all-port rule',
    );
  } else {
    requireEqual(taskAll.length, 1, 'unrestricted task egress rule count');
    requireEqual(taskAll[0].cidr_ipv4, '0.0.0.0/0', 'task egress CIDR');
    requireEqual(taskAll[0].ip_protocol, '-1', 'task egress protocol');
    requireEqual(taskHttps.length, 0, 'declared-only HTTPS rule on public egress');
    pass('task egress permits outbound traffic (0.0.0.0/0)');
  }

  if (scenario.hasAudit) {
    const auditGroup = single(entries, 'aws_cloudwatch_log_group', 'audit').values;
    requireEqual(
      auditGroup.name,
      `/aid/${ctx.projectNamespace}/${ctx.projectName}/audit`,
      'audit log group name',
    );
    requireEqual(auditGroup.retention_in_days, 400, 'audit log group retention');
    pass(`audit log group ${auditGroup.name} has ${auditGroup.retention_in_days}-day retention`);
  }

  // Emit the IDs the live Floci checks need.
  ctx.clusterArn = cluster.arn;
  ctx.serviceName = service.values.name;
  ctx.serviceArn = service.values.arn;
  ctx.targetGroupArn = targetGroup.arn;
}

/** @param {any} ctx */
export async function assertRunningDeployment(ctx) {
  section('Running ECS service, ALB target and CloudWatch logs (Floci)');

  const described = await waitFor(
    'ECS service running',
    async () => {
      const response = await ctx.floci.describeServices(ctx.clusterArn, [ctx.serviceName]);
      const service = response.services?.[0];
      if (service === undefined) return false;
      if (service.status !== 'ACTIVE') return false;
      if (service.runningCount !== service.desiredCount || service.desiredCount < 1) return false;
      return service;
    },
    { timeoutMs: 480_000, intervalMs: 3_000 },
  );
  requireEqual(described.runningCount, 1, 'ECS running count');
  requireEqual(described.desiredCount, 1, 'ECS desired count');
  pass(`ECS service ${ctx.serviceName} is ACTIVE with ${described.runningCount}/1 running`);

  const taskArns = await waitFor(
    'ECS task registered',
    async () => {
      const listed = await ctx.floci.listTasks(ctx.clusterArn, ctx.serviceName);
      const arns = listed.taskArns ?? [];
      if (arns.length === 0) return false;
      const tasks = await ctx.floci.describeTasks(ctx.clusterArn, arns);
      const task = tasks.tasks?.[0];
      if (task === undefined) return false;
      if (task.lastStatus === 'STOPPED') {
        throw new Error(
          `task stopped: ${task.stoppedReason ?? 'unknown reason'} (${task.stopCode ?? ''})`,
        );
      }
      return task.lastStatus === 'RUNNING' ? arns : false;
    },
    { timeoutMs: 300_000, intervalMs: 2_000 },
  );
  const tasks = await ctx.floci.describeTasks(ctx.clusterArn, taskArns);
  const task = tasks.tasks?.[0];
  requireEqual(task?.lastStatus, 'RUNNING', 'ECS task last status');
  pass(`ECS task ${task.taskArn.split('/').pop()} is RUNNING`);

  const health = await waitFor(
    'ALB target healthy',
    async () => {
      const targets = await ctx.floci.describeTargetHealth(ctx.targetGroupArn);
      if (targets.length === 0) return false;
      const unhealthy = targets.filter((target) => target.state === 'unhealthy');
      if (unhealthy.length > 0) {
        throw new Error(
          `target unhealthy: ${unhealthy.map((target) => `${target.id}:${target.reason}`).join(', ')}`,
        );
      }
      return targets.every((target) => target.state === 'healthy') ? targets : false;
    },
    { timeoutMs: 300_000, intervalMs: 2_000 },
  );
  require(health.length >= 1, 'ALB has no registered targets');
  for (const target of health) {
    requireEqual(target.port, 8080, 'target health port');
  }
  pass(`ALB target ${health[0].id}:${health[0].port} is healthy`);

  const groups = await ctx.floci.describeLogGroups(ctx.logGroupName);
  const group = (groups.logGroups ?? []).find((entry) => entry.logGroupName === ctx.logGroupName);
  require(group !== undefined, `CloudWatch log group ${ctx.logGroupName} was not created`);
  pass(`CloudWatch log group ${ctx.logGroupName} exists`);
}

/**
 * Poll the task's awslogs stream until `pattern` appears in its events.
 *
 * @param {any} ctx
 * @param {string} pattern
 */
export async function waitForLogPattern(ctx, pattern) {
  return waitFor(
    `CloudWatch logs containing ${JSON.stringify(pattern)}`,
    async () => {
      const streams = await ctx.floci.describeLogStreams(ctx.logGroupName);
      const names = (streams.logStreams ?? []).map((stream) => stream.logStreamName);
      if (names.length === 0) return false;
      let text = '';
      for (const streamName of names.slice(0, 3)) {
        const events = await ctx.floci.getLogEvents(ctx.logGroupName, streamName, 500);
        text += (events.events ?? []).map((event) => event.message).join('\n');
      }
      return text.includes(pattern) ? text : false;
    },
    { timeoutMs: 90_000, intervalMs: 2_000 },
  );
}
