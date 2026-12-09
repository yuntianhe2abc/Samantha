locals {
  use_cloudfront      = var.api_domain == ""
  managed_certificate = !local.use_cloudfront && var.certificate_arn == "" && var.dns_zone_id != ""
}

resource "aws_acm_certificate" "api" {
  count             = local.managed_certificate ? 1 : 0
  domain_name       = var.api_domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "validate_api" {
  count   = local.managed_certificate ? 1 : 0
  zone_id = var.dns_zone_id
  name    = one(aws_acm_certificate.api[0].domain_validation_options).resource_record_name
  type    = one(aws_acm_certificate.api[0].domain_validation_options).resource_record_type
  records = [one(aws_acm_certificate.api[0].domain_validation_options).resource_record_value]
  ttl     = 300
}

resource "aws_acm_certificate_validation" "api" {
  count                   = local.managed_certificate ? 1 : 0
  certificate_arn         = aws_acm_certificate.api[0].arn
  validation_record_fqdns = [aws_route53_record.validate_api[0].fqdn]
}
