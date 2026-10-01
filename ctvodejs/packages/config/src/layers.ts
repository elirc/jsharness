export type ConfigValue = null | boolean | number | string | ConfigValue[] | ConfigObject;
export interface ConfigObject {
    [key: string]: ConfigValue;
}

export type ConfigLayerKind = "defaults" | "user" | "workspace" | "environment" | "cli";

export interface ConfigLayerSource {
    kind: ConfigLayerKind;
    label: string;
    file?: string;
}

export interface ConfigLayer {
    source: ConfigLayerSource;
    config: ConfigObject;
}

export interface EffectiveConfig {
    config: ConfigObject;
    origins: ReadonlyMap<string, ConfigLayerSource>;
}

const precedence: Record<ConfigLayerKind, number> = {
    defaults: 0,
    user: 20,
    workspace: 30,
    environment: 35,
    cli: 40,
};

function isConfigObject(value: ConfigValue | undefined): value is ConfigObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneValue(value: ConfigValue): ConfigValue {
    if (Array.isArray(value)) {
        return value.map(cloneValue);
    }
    if (isConfigObject(value)) {
        return Object.fromEntries(
            Object.entries(value).map(([key, child]) => [key, cloneValue(child)]),
        );
    }
    return value;
}

function assignOrigins(
    value: ConfigValue,
    path: string,
    source: ConfigLayerSource,
    origins: Map<string, ConfigLayerSource>,
): void {
    if (isConfigObject(value)) {
        for (const [key, child] of Object.entries(value)) {
            assignOrigins(child, path === "" ? key : `${path}.${key}`, source, origins);
        }
        return;
    }
    origins.set(path, source);
}

function mergeObjects(
    base: ConfigObject,
    overlay: ConfigObject,
    source: ConfigLayerSource,
    origins: Map<string, ConfigLayerSource>,
    parentPath = "",
): void {
    for (const [key, overlayValue] of Object.entries(overlay)) {
        const path = parentPath === "" ? key : `${parentPath}.${key}`;
        const baseValue = base[key];

        if (isConfigObject(baseValue) && isConfigObject(overlayValue)) {
            mergeObjects(baseValue, overlayValue, source, origins, path);
            continue;
        }

        base[key] = cloneValue(overlayValue);
        assignOrigins(overlayValue, path, source, origins);
    }
}

export class ConfigLayerStack {
    readonly #layers: ConfigLayer[] = [];

    constructor(layers: ConfigLayer[] = []) {
        this.#layers.push(...layers);
    }

    push(layer: ConfigLayer): void {
        this.#layers.push(layer);
    }

    layers(): readonly ConfigLayer[] {
        return this.#layers;
    }

    effectiveConfig(): EffectiveConfig {
        const config: ConfigObject = {};
        const origins = new Map<string, ConfigLayerSource>();
        const orderedLayers = this.#layers
            .map((layer, insertionIndex) => ({ insertionIndex, layer }))
            .sort(
                (left, right) =>
                    precedence[left.layer.source.kind] - precedence[right.layer.source.kind] ||
                    left.insertionIndex - right.insertionIndex,
            );

        for (const { layer } of orderedLayers) {
            mergeObjects(config, layer.config, layer.source, origins);
        }

        return { config, origins };
    }
}
