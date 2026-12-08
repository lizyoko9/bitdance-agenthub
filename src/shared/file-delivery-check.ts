export interface FileDeliveryTarget {
  path: string
  format: 'json' | 'markdown' | 'text'
}

export type FileDeliveryCheckStatus = 'pass' | 'fail' | 'unverified'

export interface FileDeliveryEvidence {
  intent: 'create' | 'update' | 'verify'
  change: 'created' | 'changed' | 'unchanged' | 'unverified' | 'not_required'
  write: 'verified' | 'unverified' | 'not_required'
  beforeSha256?: string
}

export interface FileDeliveryRequirementCheck {
  requirement: string
  status: FileDeliveryCheckStatus
  location?: string
  expected?: string
  observed?: string
  reason?: string
}

export interface FileDeliveryCheck extends FileDeliveryTarget {
  status: FileDeliveryCheckStatus
  sha256?: string
  reason?: string
  evidence?: FileDeliveryEvidence
  formatStatus?: FileDeliveryCheckStatus
  requirements?: FileDeliveryRequirementCheck[]
}
