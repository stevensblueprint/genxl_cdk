import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";

export class GenxlCdkStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpc = new ec2.Vpc(this, "EcsVpc", {
      maxAzs: 2,
      natGateways: 1,
    });

    const ecsSecurityGroup = new ec2.SecurityGroup(this, "EcsSecurityGroup", {
      vpc,
      description: "Security group for ECS instances",
      allowAllOutbound: true,
    });

    ecsSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(3000),
      "Allow HTTP traffic to application"
    );

    ecsSecurityGroup.addIngressRule(
      ecsSecurityGroup,
      ec2.Port.tcp(27017),
      "Allow MongoDB traffic"
    );

    const cluster = new ecs.Cluster(this, "EcsCluster", {
      vpc,
      clusterName: "app-mongodb-cluster",
    });

    const launchTemplate = new ec2.LaunchTemplate(this, "EcsLaunchTemplate", {
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T3,
        ec2.InstanceSize.MEDIUM
      ),
      machineImage: ecs.EcsOptimizedImage.amazonLinux2(),
      securityGroup: ecsSecurityGroup,
      userData: ec2.UserData.forLinux(),
      blockDevices: [
        {
          deviceName: "/dev/xvda", // Root volume
          volume: ec2.BlockDeviceVolume.ebs(20, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
        {
          deviceName: "/dev/xvdf", // Additional EBS volume for MongoDB data
          volume: ec2.BlockDeviceVolume.ebs(50, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
      ],
    });

    const autoScalingGroup = new cdk.aws_autoscaling.AutoScalingGroup(
      this,
      "EcsAutoScalingGroup",
      {
        vpc,
        launchTemplate,
        minCapacity: 1,
        maxCapacity: 1,
        desiredCapacity: 1,
      }
    );

    const capacityProvider = new ecs.AsgCapacityProvider(
      this,
      "AsgCapacityProvider",
      {
        autoScalingGroup,
        enableManagedScaling: true,
        enableManagedTerminationProtection: false,
      }
    );

    cluster.addAsgCapacityProvider(capacityProvider);

    const logGroup = new logs.LogGroup(this, "EcsLogGroup", {
      logGroupName: "/ecs/app-mongodb",
      retention: logs.RetentionDays.ONE_WEEK,
    });

    const taskDefinition = new ecs.Ec2TaskDefinition(this, "TaskDefinition", {
      family: "app-mongodb-task",
      networkMode: ecs.NetworkMode.BRIDGE,
    });

    taskDefinition.addVolume({
      name: "mongodb-data",
      host: {
        sourcePath: "/mnt/mongodb-data",
      },
    });

    const mongoContainer = taskDefinition.addContainer("MongoDBContainer", {
      image: ecs.ContainerImage.fromRegistry("mongo:latest"),
      memoryLimitMiB: 512,
      environment: {
        MONGO_INITDB_ROOT_USERNAME: "admin",
        MONGO_INITDB_ROOT_PASSWORD: "password123", // Use AWS Secrets Manager in production
      },
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: "mongodb",
        logGroup,
      }),
      essential: true,
    });

    mongoContainer.addMountPoints({
      sourceVolume: "mongodb-data",
      containerPath: "/data/db",
      readOnly: false,
    });

    mongoContainer.addPortMappings({
      containerPort: 27017,
      hostPort: 27017,
      protocol: ecs.Protocol.TCP,
    });

    const appContainer = taskDefinition.addContainer("ApplicationContainer", {
      image: ecs.ContainerImage.fromRegistry("your-app-image:latest"),
      memoryLimitMiB: 512,
      environment: {
        MONGODB_URI:
          "mongodb://admin:password123@localhost:27017/myapp?authSource=admin",
        NODE_ENV: "production",
      },
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: "application",
        logGroup,
      }),
      essential: true,
    });

    appContainer.addPortMappings({
      containerPort: 3000,
      hostPort: 3000,
      protocol: ecs.Protocol.TCP,
    });

    const service = new ecs.Ec2Service(this, "EcsService", {
      cluster,
      taskDefinition,
      serviceName: "app-mongodb-service",
      desiredCount: 1,
    });

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      // Wait for the EBS volume to be available
      "while [ ! -e /dev/xvdf ]; do sleep 1; done",
      // Check if volume is already formatted
      "if ! file -s /dev/xvdf | grep -q ext4; then",
      "  mkfs -t ext4 /dev/xvdf",
      "fi",
      // Create mount point and mount the volume
      "mkdir -p /mnt/mongodb-data",
      "mount /dev/xvdf /mnt/mongodb-data",
      // Add to fstab for persistence across reboots
      'echo "/dev/xvdf /mnt/mongodb-data ext4 defaults,nofail 0 2" >> /etc/fstab',
      // Set proper permissions for MongoDB
      "chown -R 999:999 /mnt/mongodb-data",
      "chmod -R 755 /mnt/mongodb-data"
    );

    new ec2.LaunchTemplate(this, "UpdatedEcsLaunchTemplate", {
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T3,
        ec2.InstanceSize.MEDIUM
      ),
      machineImage: ecs.EcsOptimizedImage.amazonLinux2(),
      securityGroup: ecsSecurityGroup,
      userData,
      blockDevices: [
        {
          deviceName: "/dev/xvda",
          volume: ec2.BlockDeviceVolume.ebs(20, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
        {
          deviceName: "/dev/xvdf",
          volume: ec2.BlockDeviceVolume.ebs(50, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
      ],
    });

    new cdk.CfnOutput(this, "ClusterName", {
      value: cluster.clusterName,
      description: "ECS Cluster Name",
    });

    new cdk.CfnOutput(this, "ServiceArn", {
      value: service.serviceArn,
      description: "ECS Service ARN",
    });
  }
}
