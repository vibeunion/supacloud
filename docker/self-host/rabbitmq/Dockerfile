FROM rabbitmq:4.1.4-management-alpine

# Enable MQTT and HTTP auth backend offline so RabbitMQ enforces per-project
# credentials and `tenants/{project_ref}/#` Topic ACLs via control-bff.
RUN rabbitmq-plugins enable --offline rabbitmq_mqtt rabbitmq_auth_backend_http

COPY rabbitmq.conf /etc/rabbitmq/rabbitmq.conf
