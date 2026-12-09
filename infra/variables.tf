variable "aws_region" {
  type    = string
  default = "ap-southeast-2"
}

variable "api_domain" {
  type    = string
  default = ""
}

variable "dns_zone_id" {
  type    = string
  default = ""
}

variable "certificate_arn" {
  type    = string
  default = ""
}

variable "api_secret_arn" {
  type = string
}

variable "image_uri" {
  type    = string
  default = ""
}

variable "supabase_url" {
  type = string
}

variable "vercel_origin" {
  type = string
}

variable "demo_mode" {
  type    = bool
  default = true
}

variable "enable_azure_ocr" {
  type    = bool
  default = false
}

variable "github_repository" {
  type    = string
  default = "yuntianhe2abc/Samantha"
}

variable "github_oidc_provider_arn" {
  type    = string
  default = ""
}
