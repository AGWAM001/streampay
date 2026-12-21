package com.streampay.sdk;

import com.streampay.sdk.generated.AdminOperations;
import java.util.Objects;

/** Typed client for the StreamAdmin contract. */
public class StreamAdminClient extends AdminOperations {
    public StreamAdminClient(ClientConfig config) {
        super(config, requireAdminContractId(config));
    }

    public StreamAdminClient(String adminContractId) {
        this(ClientConfig.builder().adminContractId(adminContractId).build());
    }

    private static String requireAdminContractId(ClientConfig config) {
        Objects.requireNonNull(config, "config");
        String adminContractId = config.adminContractId();
        if (adminContractId == null || adminContractId.isBlank()) {
            throw new IllegalArgumentException("adminContractId is required");
        }
        return adminContractId;
    }
}
