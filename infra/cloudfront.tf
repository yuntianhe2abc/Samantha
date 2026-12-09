resource "aws_subnet" "origin" {
  count             = local.use_cloudfront ? 2 : 0
  vpc_id            = aws_vpc.demo.id
  availability_zone = data.aws_availability_zones.available.names[count.index]
  cidr_block        = cidrsubnet(aws_vpc.demo.cidr_block, 8, count.index + 2)
}

data "aws_ec2_managed_prefix_list" "cloudfront" {
  count = local.use_cloudfront ? 1 : 0
  name  = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_vpc_security_group_ingress_rule" "cloudfront" {
  count             = local.use_cloudfront ? 1 : 0
  security_group_id = aws_security_group.load_balancer.id
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront[0].id
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
}

resource "aws_lb_listener" "cloudfront" {
  count             = local.use_cloudfront ? 1 : 0
  load_balancer_arn = aws_lb.api.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}

resource "aws_cloudfront_vpc_origin" "api" {
  count = local.use_cloudfront ? 1 : 0

  vpc_origin_endpoint_config {
    name                   = "samantha-api"
    arn                    = aws_lb.api.arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "http-only"

    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }

  depends_on = [aws_internet_gateway.demo, aws_lb_listener.cloudfront, aws_vpc_security_group_ingress_rule.cloudfront]
}

resource "aws_cloudfront_distribution" "api" {
  count            = local.use_cloudfront ? 1 : 0
  enabled          = true
  comment          = "Samantha API"
  is_ipv6_enabled  = true
  http_version     = "http2"
  retain_on_delete = false

  origin {
    domain_name = aws_lb.api.dns_name
    origin_id   = "samantha-api"

    vpc_origin_config {
      vpc_origin_id = aws_cloudfront_vpc_origin.api[0].id
    }
  }

  default_cache_behavior {
    target_origin_id         = "samantha-api"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
    origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac" # AllViewerExceptHostHeader
  }

  dynamic "custom_error_response" {
    for_each = toset([400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504])
    content {
      error_code            = custom_error_response.value
      error_caching_min_ttl = 0
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
