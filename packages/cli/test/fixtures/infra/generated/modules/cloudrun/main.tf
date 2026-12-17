locals {
  app = {
    for id, service in var.services : id => service
    if(service.target == "container" || service.target == "serverless") && service.runtime == null
  }

  # Cloud Run names allow lowercase letters, digits and hyphens only, are at most 63
  # characters, and become the URL path -- while a namespace may carry a dot
  # (`aid.test`), and a trailing hyphen after truncation is not legal. Both are cleared
  # here; a name that still cannot start a request is refused by the precondition below.
  name = {
    for id, service in local.app :
    id => substr(
      replace(
        replace(lower("${var.project.namespace}-${var.project.name}-${id}"), "/[^a-z0-9-]/", "-"),
        "/-+$/",
        "",
      ),
      0,
      63,
    )
  }

  # Service account ids are 6-30 characters and must start with a letter, so the same
  # name with a fixed prefix keeps even a one-character project legal.
  account_id = {
    for id, service in local.app :
    id => substr(
      replace(
        replace(lower("aid-${var.project.namespace}-${var.project.name}-${id}"), "/[^a-z0-9-]/", "-"),
        "/-+$/",
        "",
      ),
      0,
      30,
    )
  }

  # Repository id: lowercase letters, digits and hyphens, 4-63 characters, so the
  # namespace and project name are enough without the service id.
  repository_id = replace(
    replace(lower("${var.project.namespace}-${var.project.name}"), "/[^a-z0-9-]/", "-"),
    "/-+$/",
    "",
  )

  # One binding per (service, secret). Keyed by both because two services may read the
  # same secret and each needs its own grant for its own identity.
  secret_env = {
    for pair in flatten([
      for id, service in local.app : [
        for variable in service.env : { service = id, name = variable.name }
        if variable.secret
      ]
    ]) : "${pair.service}/${pair.name}" => pair
  }

  # A service whose models name Vertex calls it with its own service account, so the
  # project role below is the only credential it needs -- the same shape as the AWS
  # modules' `local.bedrock`, and derived from `providers` rather than from a flag. A
  # service that binds a managed corpus joins the set too: `:retrieveContexts` needs the
  # same role, and one grant covers both.
  vertex = {
    for id, service in local.app : id => service
    if contains(service.providers, "google") || contains(keys(local.knowledge_base_services), id)
  }

  # A service that binds a corpus. Keyed separately so `local.vertex` can union it
  # with the services that name `google` as a model provider.
  knowledge_base_services = {
    for id, service in local.app : id => service
    if length([
      for base_id, base in var.knowledge_bases : base
      if base.id != "" && length(setintersection(toset(base.retrievers), toset(service.ingest))) > 0
    ]) > 0
  }

  # Exported only to a service that binds one of the base's retrievers, and only once
  # the corpus exists: the runtime raises a named error for a missing id, while an empty
  # string would read as a corpus with no documents.
  knowledge_base_env = {
    for id, service in local.app : id => {
      for base_id, base in var.knowledge_bases :
      base.env_name => base.id
      if base.id != "" && length(setintersection(toset(base.retrievers), toset(service.ingest))) > 0
    }
  }

  # The template name the runtime reads. Exported only once the resource exists.
  model_armor_env = {
    for id, name in var.model_armor_templates : id => {
      MODEL_ARMOR_TEMPLATE = name
    }
    if name != ""
  }

  # The managed archive destination is exported to every workload owned by this module.
  # `var.archive` is null for a bring-your-own destination, where the operator supplies
  # the variable through the service environment instead.
  archive_env = {
    for id, service in local.app : id => var.archive == null ? {} : {
      (var.archive.uri_env) = var.archive.destination
    }
  }

  # The Vertex adapter reads its project and location from the environment, and Cloud Run
  # sets neither. Both facts are already inputs here, so they are supplied rather than
  # left to fail on the first model call. A variable the spec declares itself wins:
  # pointing a service at another project is a decision, not a mistake to overwrite.
  vertex_defaults = {
    GOOGLE_CLOUD_PROJECT = var.project_id
    GOOGLE_CLOUD_REGION  = var.region
  }

  vertex_env = {
    for id, service in local.vertex : id => {
      for name, value in local.vertex_defaults : name => value
      if !contains([for variable in service.env : variable.name], name)
    }
  }
}

resource "google_service_account" "service" {
  for_each     = local.app
  account_id   = local.account_id[each.key]
  display_name = "${var.project.namespace}-${var.project.name}-${each.key}"
}

# Vertex AI authenticates with the service account, so a `google`-backed service needs
# no key in state -- the same bargain as the AWS modules' Bedrock grant. The role is
# project-scoped because `aiplatform.user` has no per-service resource to attach to, and
# it is granted only to a service that names the provider.
resource "google_project_iam_member" "vertex" {
  for_each = local.vertex

  project = var.project_id
  role    = "roles/aiplatform.user"
  member  = "serviceAccount:${google_service_account.service[each.key].email}"
}

# `roles/storage.objectCreator` allows create only -- no read, list or delete -- and the
# IAM condition narrows it to the archive prefix. Read access belongs to the operator/CLI.
resource "google_storage_bucket_iam_member" "archive" {
  for_each = var.archive == null ? {} : local.app
  bucket   = var.archive.bucket
  role     = "roles/storage.objectCreator"
  member   = "serviceAccount:${google_service_account.service[each.key].email}"

  condition {
    title      = "archive-prefix-write"
    expression = "resource.name.startsWith(\"projects/_/buckets/${var.archive.bucket}/objects/${var.archive.prefix}/\")"
  }
}

resource "google_cloud_run_v2_service" "service" {
  for_each = local.app

  name                = local.name[each.key]
  location            = var.region
  labels              = var.tags
  deletion_protection = var.deletion_protection

  template {
    service_account = google_service_account.service[each.key].email

    # Cloud Run defaults to 80 concurrent requests per instance, which suits an ASGI
    # app that awaits models; lower it for a service whose memory grows per request.
    # A `serverless` service keeps the function model it asked for -- one request at a
    # time per instance -- unless the sizing input says otherwise.
    max_instance_request_concurrency = coalesce(
      try(var.cloudrun_sizing[each.key].concurrency, null),
      each.value.target == "serverless" ? 1 : 80,
    )

    scaling {
      min_instance_count = coalesce(try(var.cloudrun_sizing[each.key].min_instances, null), 0)
      max_instance_count = coalesce(try(var.cloudrun_sizing[each.key].max_instances, null), 10)
    }

    containers {
      # `lookup` rather than an index: a missing entry is a business input still to
      # supply, and the precondition below should say so instead of an index error.
      image = lookup(var.image_uris, each.key, "")

      # The generated Dockerfile reads `$PORT` and defaults it to 8080, which is also
      # the port Cloud Run sends traffic to.
      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = coalesce(try(var.cloudrun_sizing[each.key].cpu, null), "1")
          memory = "${coalesce(try(var.cloudrun_sizing[each.key].memory_mb, null), 512)}Mi"
        }
      }

      dynamic "env" {
        for_each = {
          for variable in each.value.env : variable.name => variable
          if variable.secret == false && variable.value != null
        }
        content {
          name  = env.value.name
          value = env.value.value
        }
      }

      # A secret is a reference, not a value: the image reads it from the environment,
      # and the value never enters state or a plan file.
      dynamic "env" {
        for_each = {
          for variable in each.value.env : variable.name => variable
          if variable.secret
        }
        content {
          name = env.value.name
          value_source {
            secret_key_ref {
              secret  = lookup(var.secret_ids, env.value.name, "")
              version = "latest"
            }
          }
        }
      }

      # Vertex reads the project and location it should call from the environment, so a
      # service that names `google` gets both without the spec restating them.
      dynamic "env" {
        for_each = lookup(local.vertex_env, each.key, {})
        content {
          name  = env.key
          value = env.value
        }
      }

      # The corpus name the runtime reads its retriever from. Exported only to a service
      # that binds the base, and only once the corpus exists.
      dynamic "env" {
        for_each = lookup(local.knowledge_base_env, each.key, {})
        content {
          name  = env.key
          value = env.value
        }
      }

      # The Model Armor template the runtime guards with, exported only when the plan
      # owns one, so an operator-created template still reaches its service through the
      # service env the spec declares.
      dynamic "env" {
        for_each = lookup(local.model_armor_env, each.key, {})
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = lookup(local.archive_env, each.key, {})
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = contains(keys(var.image_uris), each.key)
      error_message = "No image_uris entry for \"${each.key}\". Name the container image this service runs."
    }

    precondition {
      condition = alltrue([
        for variable in each.value.env : contains(keys(var.secret_ids), variable.name)
        if variable.secret
      ])
      error_message = "Service \"${each.key}\" references a secret with no secret_ids entry. Add name -> Secret Manager secret id for every secret it declares."
    }

    precondition {
      condition     = can(regex("^[a-z][a-z0-9-]*$", local.name[each.key]))
      error_message = "Service name \"${local.name[each.key]}\" cannot be a Cloud Run name: it must start with a lowercase letter. Shorten or rename the project namespace."
    }
  }
}

# Without this binding the service account cannot read a secret, and the image fails on
# its first model call rather than at plan time. `for_each` over an empty map rather than
# `count`, because a binding with no secret id is invalid rather than merely empty.
resource "google_secret_manager_secret_iam_member" "accessor" {
  for_each = length(var.secret_ids) > 0 ? local.secret_env : {}

  secret_id = lookup(var.secret_ids, each.value.name, each.value.name)
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.service[each.value.service].email}"
}

# Cloud Run authenticates every request by default. A model gateway is a public URL, so
# the operator asks for the allUsers binding explicitly instead of getting it silently.
resource "google_cloud_run_v2_service_iam_member" "invoker" {
  for_each = var.allow_unauthenticated ? local.app : {}

  name     = google_cloud_run_v2_service.service[each.key].name
  location = google_cloud_run_v2_service.service[each.key].location
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# The registry the images are pushed to. It is created once per project, not per
# service, and only when there is a service to run.
resource "google_artifact_registry_repository" "images" {
  for_each = length(local.app) > 0 ? { images = true } : {}

  location      = var.region
  repository_id = substr(local.repository_id, 0, 63)
  format        = "DOCKER"
  labels        = var.tags
}
