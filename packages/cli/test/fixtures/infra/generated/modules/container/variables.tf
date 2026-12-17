variable "project" {
  type = object({
    name      = string
    namespace = string
  })
}

variable "services" {
  description = "The plan services, verbatim. Entries not targeting container are ignored."
  type = map(object({
    target       = string
    streaming    = bool
    providers    = list(string)
    ingest       = list(string)
    secret_names = list(string)
    # Every guardrail engine the spec names; `bedrock` means this build calls one.
    guardrail_engines = list(string)
    # Set only by a `batch` service; the other targets ignore it and the entrypoint does
    # not read it, but the shared variable type must admit it.
    pipeline = optional(string)
    # Set when the service runs on a managed agent runtime. `any` because the runtime
    # module owns that shape; this one only needs to know the service is not its own.
    runtime = optional(any)
    routes = list(object({
      pipeline = string
      method   = string
      path     = string
    }))
    env = list(object({
      name   = string
      secret = bool
      from   = string
      value  = optional(string)
    }))
  }))
}

variable "image_uris" {
  description = "Business input: the released tag each container service runs."
  type        = map(string)
}

variable "secret_arns" {
  description = "Business input: Secrets Manager ARN per secret name, injected by the task."
  type        = map(string)
  default     = {}
}

variable "container_sizing" {
  description = "Business input: per-service CPU units, memory and task count."
  type = map(object({
    cpu           = optional(number)
    memory_mb     = optional(number)
    desired_count = optional(number)
  }))
  default = {}
}

variable "tags" {
  type    = map(string)
  default = {}
}

# Networking. Leave vpc_id empty to have the module build a two-AZ VPC; set it,
# with both subnet lists, to deploy into a VPC you already run.
variable "vpc_id" {
  type    = string
  default = ""
}

variable "public_subnet_ids" {
  description = "Subnets the load balancer sits in. Two, in different AZs."
  type        = list(string)
  default     = []
}

variable "private_subnet_ids" {
  description = "Subnets the tasks run in. Needs egress to pull an image; the created VPC gets a NAT gateway."
  type        = list(string)
  default     = []
}

variable "vpc_cidr" {
  description = "Required when the module builds the VPC; ignored when vpc_id is set. The module will not guess a network range."
  type        = string
  default     = ""
}

# Placement of the shared load balancer. `false` publishes it and admits HTTP from
# anywhere; `true` gives it no public address, puts it in the private subnets, and admits
# only internal_allow_from. Defaults keep an environment that says nothing reachable on
# the internet, which is what every environment got before the flag existed.
variable "internal" {
  type    = bool
  default = false
}

variable "internal_allow_from" {
  description = "Source CIDRs admitted to an internal load balancer. Required when internal is true: an internal listener that admits nobody is an outage that plans cleanly."
  type        = list(string)
  default     = []
}

# Egress. The default admits every destination, which is what every environment got
# before the value existed. `true` admits DNS, HTTPS and the declared private ranges,
# and nothing else.
variable "egress_declared_only" {
  type    = bool
  default = false
}

variable "egress_private_cidrs" {
  description = "Extra destinations reachable on any port when egress_declared_only is true. The module adds the VPC range itself when it builds the VPC; set this when deploying into a VPC you already run."
  type        = list(string)
  default     = []
}

variable "health_check_path" {
  description = "Path the target group probes. Any 2xx-4xx counts, so a 404 still proves the task answers."
  type        = string
  default     = "/"
}

variable "idle_timeout" {
  description = "Load balancer idle timeout in seconds. Raise it for a long streaming response."
  type        = number
  default     = 300
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "bedrock_region" {
  description = "Region for Bedrock calls. Empty means the region this stack deploys into."
  type        = string
  default     = ""
}

variable "guardrails" {
  description = "Managed guardrails to provision, keyed by service id. Empty means no service owns one."
  type = map(object({
    id      = string
    message = string
    content = list(object({ type = string, strength = string }))
    topics  = list(object({ name = string, definition = string }))
    words   = list(string)
    pii     = list(object({ type = string, action = string }))
  }))
  default = {}
}

variable "knowledge_bases" {
  description = "Managed bases this module may read, with the id and ARN the env root resolved."
  type = map(object({
    # Empty until the base exists. The grant and the environment skip it while it is.
    id  = optional(string, "")
    arn = optional(string, "")
    # The name the runtime reads the id from. Computed by the CLI, not here: HCL has no
    # regex-lower-case-UPPER pipeline that would match the Python spelling exactly.
    env_name   = string
    retrievers = list(string)
  }))
  default = {}
}

variable "archive" {
  description = "The managed trace archive destination this module writes under. Null when none is managed."
  type = object({
    kind        = string
    uri_env     = string
    destination = string
    bucket      = string
    prefix      = string
  })
  default = null
}
