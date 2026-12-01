# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

uds {
  bundle_api_version = "uds.dev/v1alpha1"
}

metadata {
  name        = "neuvector-test"
  description = "A UDS bundle for deploying NeuVector and its dependencies on a development cluster"
  version     = "dev"
}

package "neuvector" {
  source = "../zarf-package-neuvector-${sys.arch}-dev.tar.zst"

  signature_verification {
    verify = false
  }
}
