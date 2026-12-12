//! Preserve facts about enclosing bindings while traversing a nested callable.
//! Each table is listed once to keep its save and restore operations paired.

use super::{Span, StaticAliasPath, StaticHookAliasCollector};

trait PathKey {
    fn path(&self) -> &StaticAliasPath;
}

impl PathKey for StaticAliasPath {
    fn path(&self) -> &StaticAliasPath {
        self
    }
}

impl<T> PathKey for (StaticAliasPath, T) {
    fn path(&self) -> &StaticAliasPath {
        &self.0
    }
}

impl StaticHookAliasCollector<'_> {
    // Inner assignments can invalidate the caller's paths while visiting the
    // body. Restore that state on exit for both regular and lexical functions.
    pub(super) fn with_callable_scope(&mut self, span: Span, visit: impl FnOnce(&mut Self)) {
        if self.function_depth > 0
            && (self
                .unreferenced_callable_spans
                .contains(&(span.start, span.end))
                || self
                    .deferred_accessor_spans
                    .contains(&(span.start, span.end)))
        {
            return;
        }
        let depth = self.function_depth + 1;

        macro_rules! scoped_paths {
            (maps [$($map:ident,)+] sets [$($set:ident,)+]) => {{
                let outer = |path: &StaticAliasPath| self.path_owner_depth(path) < depth;
                $(let $map = self.$map.iter()
                    .filter(|(key, _)| outer(key.path()))
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect::<Vec<_>>();)+
                $(let $set = self.$set.iter().filter(|key| outer(key.path()))
                    .cloned().collect::<Vec<_>>();)+

                self.function_control_baselines.push(self.control_depth);
                self.function_depth = depth;
                self.current_callable_spans.push((span.start, span.end));
                visit(self);
                self.current_callable_spans.pop();
                self.function_control_baselines.pop();
                self.function_depth = depth - 1;

                // New local paths survive the visit. Determine ownership using
                // the updated binding and dynamic receiver tables.
                let local = |path: &StaticAliasPath| Self::path_owner_depth_from_maps(
                    &self.binding_owner_depths, &self.dynamic_path_owner_depths, path,
                ) >= depth;
                $(
                    self.$map.retain(|key, _| local(key.path()));
                    self.$map.extend($map);
                )+
                $(
                    self.$set.retain(|key| local(key.path()));
                    self.$set.extend($set);
                )+
            }};
        }

        scoped_paths! {
            maps [
                aliases,
                returned_structured_value_instances,
                dynamic_getter_properties,
                enumerable_dynamic_getter_properties,
                local_setter_properties,
                dynamic_setter_properties,
                dynamic_accessor_excluded_properties,
                local_getter_result_definedness,
                local_getter_result_truthiness,
                local_value_definedness,
                local_value_truthiness,
                callable_exposures,
                local_callable_parameters,
                local_callable_receivers,
                local_callable_results,
                local_callable_effect_spans,
                local_callable_effect_creators,
                local_class_instance_fields,
                local_auto_accessor_properties,
                local_class_instance_callables,
                local_bound_callables,
            ]
            sets [
                returned_structured_value_exclusions,
                local_getter_properties,
                enumerable_getter_properties,
                local_generator_callables,
                local_class_instances,
                open_local_class_instance_fields,
                closed_replacement_class_instances,
            ]
        }
    }
}
