package com.streampay.sdk.internal;

import java.util.List;

/** Language-neutral reference to a spec type, used by the runtime codec. */
public record TypeRef(
        String kind, String name, TypeRef item, TypeRef ok, TypeRef err, List<TypeRef> items) {
    public static TypeRef primitive(String name) {
        return new TypeRef("primitive", name, null, null, null, List.of());
    }

    public static TypeRef named(String name) {
        return new TypeRef("named", name, null, null, null, List.of());
    }

    public static TypeRef vec(TypeRef item) {
        return new TypeRef("vec", null, item, null, null, List.of());
    }

    public static TypeRef option(TypeRef item) {
        return new TypeRef("option", null, item, null, null, List.of());
    }

    public static TypeRef result(TypeRef ok, TypeRef err) {
        return new TypeRef("result", null, null, ok, err, List.of());
    }

    public static TypeRef tuple(List<TypeRef> items) {
        return new TypeRef("tuple", null, null, null, null, List.copyOf(items));
    }
}
