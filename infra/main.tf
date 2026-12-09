terraform {
  required_version = ">= 1.7"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_ecs_cluster" "samantha" {
  name = "samantha"
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/ecs/samantha-api"
  retention_in_days = 14
}

resource "aws_vpc" "demo" {
  cidr_block           = "10.86.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "samantha" }
}

resource "aws_internet_gateway" "demo" {
  vpc_id = aws_vpc.demo.id
}

resource "aws_subnet" "public" {
  count             = 2
  vpc_id            = aws_vpc.demo.id
  availability_zone = data.aws_availability_zones.available.names[count.index]
  cidr_block        = cidrsubnet(aws_vpc.demo.cidr_block, 8, count.index)
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.demo.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.demo.id
  }
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_security_group" "load_balancer" {
  name   = "samantha-alb"
  vpc_id = aws_vpc.demo.id
}

resource "aws_security_group" "api" {
  name   = "samantha-api"
  vpc_id = aws_vpc.demo.id
}

resource "aws_vpc_security_group_ingress_rule" "https" {
  count             = local.use_cloudfront ? 0 : 1
  security_group_id = aws_security_group.load_balancer.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "forward" {
  security_group_id            = aws_security_group.load_balancer.id
  referenced_security_group_id = aws_security_group.api.id
  ip_protocol                  = "tcp"
  from_port                    = 4000
  to_port                      = 4000
}

resource "aws_vpc_security_group_ingress_rule" "api" {
  security_group_id            = aws_security_group.api.id
  referenced_security_group_id = aws_security_group.load_balancer.id
  ip_protocol                  = "tcp"
  from_port                    = 4000
  to_port                      = 4000
}

resource "aws_vpc_security_group_egress_rule" "api" {
  security_group_id = aws_security_group.api.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_lb" "api" {
  name                       = "samantha-api"
  internal                   = local.use_cloudfront
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.load_balancer.id]
  subnets                    = local.use_cloudfront ? aws_subnet.origin[*].id : aws_subnet.public[*].id
  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "api" {
  name        = "samantha-api"
  port        = 4000
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.demo.id
  health_check {
    path                = "/health"
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 15
  }
}

resource "aws_lb_listener" "https" {
  count             = local.use_cloudfront ? 0 : 1
  load_balancer_arn = aws_lb.api.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn != "" ? var.certificate_arn : one(aws_acm_certificate_validation.api[*].certificate_arn)
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
  lifecycle {
    precondition {
      condition     = var.certificate_arn != "" || local.managed_certificate
      error_message = "Set dns_zone_id for managed DNS validation or supply an issued ACM certificate ARN."
    }
  }
}

resource "aws_route53_record" "api" {
  count   = local.use_cloudfront || var.dns_zone_id == "" ? 0 : 1
  zone_id = var.dns_zone_id
  name    = var.api_domain
  type    = "A"
  alias {
    name                   = aws_lb.api.dns_name
    zone_id                = aws_lb.api.zone_id
    evaluate_target_health = true
  }
}

resource "aws_iam_role" "execution" {
  name = "samantha-ecs-execution"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ecs-tasks.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "api_secrets" {
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = var.api_secret_arn }]
  })
}

resource "aws_ecs_task_definition" "api" {
  family                   = "samantha-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.api_task.arn
  container_definitions = jsonencode([{
    name         = "api", image = var.image_uri, essential = true,
    portMappings = [{ containerPort = 4000, protocol = "tcp" }]
    environment = [
      { name = "SUPABASE_URL", value = var.supabase_url },
      { name = "S3_DOCUMENTS_BUCKET", value = aws_s3_bucket.documents.bucket },
      { name = "AWS_REGION", value = var.aws_region },
      { name = "UI_ORIGINS", value = var.vercel_origin },
      { name = "SAMANTHA_AUTH_REQUIRED", value = "true" },
      { name = "SAMANTHA_DEMO", value = tostring(var.demo_mode) }
    ]
    secrets = concat(
      [for name in ["OPENAI_API_KEY", "SUPABASE_SECRET_KEY"] : { name = name, valueFrom = "${var.api_secret_arn}:${name}::" }],
      var.enable_azure_ocr ? [
        for name in ["AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT", "AZURE_DOCUMENT_INTELLIGENCE_KEY"] :
        { name = name, valueFrom = "${var.api_secret_arn}:${name}::" }
      ] : []
    )
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.api.name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "api"
      }
    }
  }])
}

resource "aws_ecs_service" "api" {
  name                               = "samantha-api"
  cluster                            = aws_ecs_cluster.samantha.id
  task_definition                    = aws_ecs_task_definition.api.arn
  desired_count                      = 1
  launch_type                        = "FARGATE"
  platform_version                   = "1.4.0"
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 4000
  }

  depends_on = [
    aws_lb_listener.https, aws_lb_listener.cloudfront, aws_iam_role_policy_attachment.execution, aws_iam_role_policy.api_secrets,
    aws_iam_role_policy.api_documents, aws_s3_bucket_policy.documents,
    aws_s3_bucket_versioning.documents, aws_s3_bucket_server_side_encryption_configuration.documents,
  ]
  lifecycle {
    ignore_changes = [task_definition]
  }
}

output "api_url" {
  value = "https://${local.use_cloudfront ? one(aws_cloudfront_distribution.api[*].domain_name) : var.api_domain}"
}

output "api_dns_target" {
  value = local.use_cloudfront ? null : aws_lb.api.dns_name
}
