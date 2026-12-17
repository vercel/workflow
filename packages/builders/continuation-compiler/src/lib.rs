use std::collections::{BTreeMap, BTreeSet};
use std::{fmt, path::Path};

use oxc_allocator::Allocator;
use oxc_ast::{AstKind, ast::*};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::{Semantic, SemanticBuilder};
use oxc_span::{GetSpan, SourceType, Span};
use oxc_syntax::symbol::SymbolId;

#[cfg(target_arch = "wasm32")]
mod wasm;

#[derive(Debug)]
pub struct Diagnostic {
    message: String,
    offset: u32,
}

impl fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} (source byte {})", self.message, self.offset)
    }
}
impl std::error::Error for Diagnostic {}

fn unsupported(span: Span, message: impl Into<String>) -> Diagnostic {
    Diagnostic {
        offset: span.start,
        message: message.into(),
    }
}

pub enum Output<'a> {
    Node,
    Vercel(&'a BTreeMap<String, String>),
}

type StateId = usize;
type Locals = BTreeSet<SymbolId>;

#[derive(Default)]
struct State {
    code: Vec<String>,
    returns: bool,
    defs: Locals,
    uses: Locals,
    live: Locals,
    handler: Option<StateId>,
    on_return: Option<(StateId, SymbolId)>,
    next: Transfer,
}

#[derive(Default)]
enum Transfer {
    #[default]
    Done,
    Replay,
    NativeRegion {
        code: String,
        after: StateId,
        scope_tail: bool,
    },
    Jump(StateId),
    OpenHook {
        options: String,
        resume: StateId,
    },
    Branch {
        test: String,
        yes: StateId,
        no: StateId,
    },
    Step {
        name: String,
        args: String,
        parallel: Option<String>,
        helper: bool,
        resume: StateId,
    },
    DynamicCall {
        callee: String,
        receiver: String,
        args: String,
        resume: StateId,
    },
    Yield {
        value: String,
        resume: StateId,
    },
}

impl Transfer {
    fn successors(&self) -> [Option<StateId>; 2] {
        match *self {
            Self::Done | Self::Replay => [None, None],
            Self::Jump(to)
            | Self::NativeRegion { after: to, .. }
            | Self::Step { resume: to, .. }
            | Self::DynamicCall { resume: to, .. }
            | Self::Yield { resume: to, .. }
            | Self::OpenHook { resume: to, .. } => [Some(to), None],
            Self::Branch { yes, no, .. } => [Some(yes), Some(no)],
        }
    }
}

struct Binding {
    span: Span,
    name: String,
    mutable: bool,
    boxed: bool,
    refs: Vec<Span>,
}

struct LiftedClosure {
    id: String,
    span: Span,
    captures: Vec<SymbolId>,
    fn_decl_sym: Option<SymbolId>,
}

#[derive(Clone, Copy)]
struct LoopTargets {
    break_to: StateId,
    continue_to: StateId,
    on_return: Option<(StateId, SymbolId)>,
}

struct Compiler<'a> {
    source: &'a str,
    semantic: &'a Semantic<'a>,
    bindings: BTreeMap<SymbolId, Binding>,
    edits: BTreeMap<u32, (u32, String)>,
    prefixes: BTreeMap<u32, Vec<String>>,
    suffixes: BTreeMap<u32, Vec<String>>,
    steps: BTreeMap<SymbolId, String>,
    effects: BTreeMap<SymbolId, String>,
    helpers: BTreeMap<SymbolId, String>,
    called_helpers: BTreeSet<String>,
    helper_aliases: BTreeMap<SymbolId, BTreeSet<String>>,
    hook_bindings: Locals,
    eager_parallel: bool,
    states: Vec<State>,
    prefix: String,
    closures_var: String,
    on_return: Option<(StateId, SymbolId)>,
    next_synthetic: usize,
    awaited_references: BTreeSet<u32>,
    replay_spans: Vec<Span>,
    closure_spans: Vec<Span>,
    loop_targets: Option<LoopTargets>,
}

fn declaration<'a>(statement: &'a Statement<'a>) -> Option<&'a Function<'a>> {
    match statement {
        Statement::FunctionDeclaration(function) => Some(function),
        Statement::ExportDeclaration(export) => match &export.declaration {
            Declaration::FunctionDeclaration(function) => Some(function),
            _ => None,
        },
        _ => None,
    }
}

fn class_name(statement: &Statement<'_>) -> Option<String> {
    match statement {
        Statement::ClassDeclaration(class) => class.id.as_ref().map(|id| id.name.to_string()),
        Statement::ExportDeclaration(export) => match &export.declaration {
            Declaration::ClassDeclaration(class) => {
                class.id.as_ref().map(|id| id.name.to_string())
            }
            _ => None,
        },
        _ => None,
    }
}

fn directive(function: &Function, name: &str) -> bool {
    function.body.as_ref().is_some_and(|body| {
        body.directives
            .iter()
            .any(|directive| directive.expression.value == name)
    })
}

fn inside(span: Span, outer: Span) -> bool {
    span.start >= outer.start && span.end <= outer.end
}

fn quote(value: &str) -> String {
    serde_json::to_string(value).expect("strings can always be encoded")
}

#[derive(Default)]
struct Syntax {
    allow_var: bool,
    suspension: bool,
    returns: Vec<(Span, Option<Span>)>,
    rejected: Option<Diagnostic>,
    jumps: bool,
    labeled_jumps: bool,
    loop_depth: usize,
    switch_depth: usize,
}

impl<'a> Visit<'a> for Syntax {
    fn visit_function(&mut self, _: &Function<'a>, _: oxc_syntax::scope::ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
    fn visit_await_expression(&mut self, _: &AwaitExpression<'a>) {
        self.suspension = true;
    }
    fn visit_yield_expression(&mut self, _: &YieldExpression<'a>) {
        self.suspension = true;
    }
    fn visit_for_of_statement(&mut self, node: &ForOfStatement<'a>) {
        if node.r#await {
            self.suspension = true;
        }
        self.loop_depth += 1;
        walk::walk_for_of_statement(self, node);
        self.loop_depth -= 1;
    }

    fn visit_for_in_statement(&mut self, node: &ForInStatement<'a>) {
        self.loop_depth += 1;
        walk::walk_for_in_statement(self, node);
        self.loop_depth -= 1;
    }

    fn visit_for_statement(&mut self, node: &ForStatement<'a>) {
        self.loop_depth += 1;
        walk::walk_for_statement(self, node);
        self.loop_depth -= 1;
    }

    fn visit_while_statement(&mut self, node: &WhileStatement<'a>) {
        self.loop_depth += 1;
        walk::walk_while_statement(self, node);
        self.loop_depth -= 1;
    }

    fn visit_do_while_statement(&mut self, node: &DoWhileStatement<'a>) {
        self.loop_depth += 1;
        walk::walk_do_while_statement(self, node);
        self.loop_depth -= 1;
    }

    fn visit_switch_statement(&mut self, node: &SwitchStatement<'a>) {
        self.switch_depth += 1;
        walk::walk_switch_statement(self, node);
        self.switch_depth -= 1;
    }

    fn visit_break_statement(&mut self, node: &BreakStatement<'a>) {
        self.labeled_jumps |= node.label.is_some();
        self.jumps |= self.loop_depth == 0 && self.switch_depth == 0;
    }

    fn visit_continue_statement(&mut self, node: &ContinueStatement<'a>) {
        self.labeled_jumps |= node.label.is_some();
        self.jumps |= self.loop_depth == 0;
    }

    fn visit_return_statement(&mut self, node: &ReturnStatement<'a>) {
        self.returns
            .push((node.span, node.argument.as_ref().map(GetSpan::span)));
        walk::walk_return_statement(self, node);
    }
    fn visit_variable_declaration(&mut self, node: &VariableDeclaration<'a>) {
        if matches!(
            node.kind,
            VariableDeclarationKind::Using | VariableDeclarationKind::AwaitUsing
        ) {
            self.suspension = true;
        } else if !matches!(
            node.kind,
            VariableDeclarationKind::Let | VariableDeclarationKind::Const
        ) && !(self.allow_var && node.kind == VariableDeclarationKind::Var)
        {
            self.rejected = Some(unsupported(
                node.span,
                "use let or const in a transformed workflow",
            ));
        }
        walk::walk_variable_declaration(self, node);
    }
}

fn syntax(statement: &Statement, allow_var: bool) -> Result<Syntax, Diagnostic> {
    let mut info = Syntax {
        allow_var,
        ..Syntax::default()
    };
    info.visit_statement(statement);
    match info.rejected.take() {
        Some(error) => Err(error),
        None => Ok(info),
    }
}

impl<'a> Compiler<'a> {
    fn state(&mut self, handler: Option<StateId>) -> StateId {
        let next = self.states.len();
        self.states.push(State {
            handler,
            on_return: self.on_return,
            ..State::default()
        });
        next
    }

    fn source(&self, span: Span) -> &'a str {
        span.source_text(self.source)
    }

    fn render(&self, span: Span) -> String {
        self.render_with_edits(span, &self.edits, &self.prefixes, &self.suffixes)
    }

    fn render_with_edits(
        &self,
        span: Span,
        edits: &BTreeMap<u32, (u32, String)>,
        prefixes: &BTreeMap<u32, Vec<String>>,
        suffixes: &BTreeMap<u32, Vec<String>>,
    ) -> String {
        let mut points = BTreeSet::new();
        for (&at, &(end, _)) in edits.range(span.start..span.end) {
            if end <= span.end {
                points.insert(at);
            }
        }
        for &at in prefixes.range(span.start..span.end).map(|(k, _)| k) {
            points.insert(at);
        }
        for &at in suffixes.range(span.start..=span.end).map(|(k, _)| k) {
            points.insert(at);
        }
        let mut result = String::new();
        let mut cursor = span.start;
        for at in points {
            if at < cursor {
                continue;
            }
            if at > cursor {
                result.push_str(self.source(Span::new(cursor, at)));
                cursor = at;
            }
            if let Some(list) = suffixes.get(&at) {
                for s in list {
                    result.push_str(s);
                }
            }
            if at < span.end
                && let Some(list) = prefixes.get(&at)
            {
                for p in list {
                    result.push_str(p);
                }
            }
            if at < span.end
                && let Some((end, replacing)) = edits.get(&at)
                && *end <= span.end
            {
                result.push_str(replacing);
                cursor = *end;
            }
        }
        if cursor < span.end {
            result.push_str(self.source(Span::new(cursor, span.end)));
        }
        result
    }

    fn observe(&mut self, state: StateId, span: Span) {
        for (&symbol, binding) in &self.bindings {
            if inside(binding.span, span) {
                self.states[state].defs.insert(symbol);
            }
            if binding
                .refs
                .iter()
                .any(|reference| inside(*reference, span))
            {
                self.states[state].uses.insert(symbol);
            }
        }
    }

    fn statement(&mut self, state: StateId, span: Span, returns: &[(Span, Option<Span>)]) {
        self.observe(state, span);
        let mut code = String::new();
        let mut start = span.start;
        for &(site, expression) in returns {
            code.push_str(&self.render(Span::new(start, site.start)));
            let value = expression.map_or_else(|| "void 0".to_string(), |expr| self.render(expr));
            code.push_str(&format!("return {}returnValue(({value}));", self.prefix));
            start = site.end;
        }
        code.push_str(&self.render(Span::new(start, span.end)));
        self.states[state].code.push(code);
        self.states[state].returns |= !returns.is_empty();
    }

    fn list(
        &mut self,
        list: &'a [Statement<'a>],
        start: StateId,
        end: Option<StateId>,
        handler: Option<StateId>,
    ) -> Result<(), Diagnostic> {
        // Hoist inner `FunctionDeclaration`s that are referenced by an earlier
        // statement in the same block (e.g. `WorkflowAgent.executeInvocation`'s
        // `executeToolWithCallbacks`) to right before their first use.
        let mut hoist_before: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        let mut hoisted_skip: BTreeSet<usize> = BTreeSet::new();
        if self.eager_parallel {
            let scoping = self.semantic.scoping();
            for (decl_idx, stmt) in list.iter().enumerate() {
                let Statement::FunctionDeclaration(func) = stmt else {
                    continue;
                };
                let Some(id) = &func.id else { continue };
                let Some(sym) = id.symbol_id.get() else { continue };
                let first_ref_idx = scoping
                    .get_resolved_reference_ids(sym)
                    .iter()
                    .filter_map(|ref_id| {
                        let at = self.semantic.reference_span(scoping.get_reference(*ref_id));
                        list[..decl_idx].iter().position(|s| inside(at, s.span()))
                    })
                    .min();
                if let Some(target_idx) = first_ref_idx {
                    hoist_before.entry(target_idx).or_default().push(decl_idx);
                    hoisted_skip.insert(decl_idx);
                }
            }
        }
        let mut current = start;
        for (index, statement) in list.iter().enumerate() {
            if let Some(decls) = hoist_before.get(&index) {
                for &decl_idx in decls {
                    self.statement(current, list[decl_idx].span(), &[]);
                }
            }
            if hoisted_skip.contains(&index) {
                continue;
            }
            if matches!(statement, Statement::VariableDeclaration(declarations)
                if matches!(declarations.kind, VariableDeclarationKind::Using | VariableDeclarationKind::AwaitUsing))
            {
                if !self.eager_parallel {
                    return Err(unsupported(
                        statement.span(),
                        "using requires the workflow runtime",
                    ));
                }
                let tail = &list[index..];
                let span = Span::new(statement.span().start, tail.last().unwrap().span().end);
                let mut info = Syntax {
                    allow_var: self.eager_parallel,
                    ..Syntax::default()
                };
                for item in tail {
                    info.visit_statement(item);
                }
                if let Some(error) = info.rejected {
                    return Err(error);
                }
                let region = self.state(handler);
                let uses = {
                    self.observe(region, span);
                    &self.states[region].uses
                };
                self.replay_spans.push(span);
                if info.jumps
                    || info.labeled_jumps
                    || !self.hook_bindings.is_disjoint(uses)
                    || self
                        .helper_aliases
                        .keys()
                        .any(|symbol| uses.contains(symbol))
                {
                    self.states[current].next = Transfer::Replay;
                } else {
                    let after = end.unwrap_or_else(|| self.state(handler));
                    self.states[current].next = Transfer::Jump(region);
                    self.states[region].returns = true;
                    self.states[region].next = Transfer::NativeRegion {
                        code: self.render(span),
                        after,
                        scope_tail: true,
                    };
                }
                return Ok(());
            }
            if let Some(next) = self.open_hook_binding(statement, current, handler)? {
                current = next;
                continue;
            }
            let info = syntax(statement, self.eager_parallel)?;
            if !(info.suspension || self.loop_targets.is_some() && info.jumps) {
                self.statement(current, statement.span(), &info.returns);
                continue;
            }
            match statement {
                Statement::BlockStatement(block) => {
                    let body = self.state(handler);
                    let after = self.state(handler);
                    self.states[current].next = Transfer::Jump(body);
                    self.list(&block.body, body, Some(after), handler)?;
                    current = after;
                }
                Statement::IfStatement(branch) => {
                    let after = self.state(handler);
                    let yes = self.state(handler);
                    let no = branch
                        .alternate
                        .as_ref()
                        .map_or(after, |_| self.state(handler));
                    self.branch(current, &branch.test, yes, no)?;
                    self.list(
                        std::slice::from_ref(&branch.consequent),
                        yes,
                        Some(after),
                        handler,
                    )?;
                    if let Some(alternate) = &branch.alternate {
                        self.list(std::slice::from_ref(alternate), no, Some(after), handler)?;
                    }
                    current = after;
                }
                Statement::WhileStatement(loop_) => {
                    let test = self.state(handler);
                    let body = self.state(handler);
                    let after = self.state(handler);
                    self.states[current].next = Transfer::Jump(test);
                    self.branch(test, &loop_.test, body, after)?;
                    self.loop_body(&loop_.body, body, after, test, handler)?;
                    current = after;
                }
                Statement::DoWhileStatement(loop_) => {
                    let body = self.state(handler);
                    let test = self.state(handler);
                    let after = self.state(handler);
                    self.states[current].next = Transfer::Jump(body);
                    self.branch(test, &loop_.test, body, after)?;
                    self.loop_body(&loop_.body, body, after, test, handler)?;
                    current = after;
                }
                Statement::ForOfStatement(loop_) if loop_.r#await => {
                    current = self.hook_loop(loop_, current, handler)?;
                }
                Statement::ForOfStatement(_) if self.eager_parallel => {
                    let span = statement.span();
                    self.replay_spans.push(span);
                    let after = self.state(handler);
                    let region = self.state(handler);
                    self.observe(region, span);
                    let uses = &self.states[region].uses;
                    if info.returns.is_empty()
                        && !info.labeled_jumps
                        && self.hook_bindings.is_disjoint(uses)
                        && !self
                            .helper_aliases
                            .keys()
                            .any(|symbol| uses.contains(symbol))
                    {
                        self.states[current].next = Transfer::Jump(region);
                        self.states[region].next = Transfer::NativeRegion {
                            code: self.render(span),
                            after,
                            scope_tail: false,
                        };
                    } else {
                        self.states[current].next = Transfer::Replay;
                    }
                    current = after;
                }
                Statement::ForStatement(loop_) => {
                    let test = self.state(handler);
                    let body = self.state(handler);
                    let update = self.state(handler);
                    let after = self.state(handler);
                    if let Some(initializer) = &loop_.init {
                        current = match initializer {
                            ForStatementInit::VariableDeclaration(declaration) => {
                                self.variable_declaration(declaration, current, handler)?
                            }
                            expression => {
                                let expression =
                                    expression.as_expression().expect("expression initializer");
                                self.expression(expression, current, handler)?.0
                            }
                        };
                    }
                    if let Some(condition) = &loop_.test {
                        self.branch(test, condition, body, after)?;
                    } else {
                        self.states[test].next = Transfer::Jump(body);
                    }
                    let updated = if let Some(expression) = &loop_.update {
                        self.expression(expression, update, handler)?.0
                    } else {
                        update
                    };
                    self.states[current].next = Transfer::Jump(test);
                    self.states[updated].next = Transfer::Jump(test);
                    self.loop_body(&loop_.body, body, after, update, handler)?;
                    current = after;
                }
                Statement::BreakStatement(jump) if jump.label.is_none() => {
                    self.loop_jump(current, jump.span, false)?;
                    current = self.state(handler);
                }
                Statement::ContinueStatement(jump) if jump.label.is_none() => {
                    self.loop_jump(current, jump.span, true)?;
                    current = self.state(handler);
                }
                Statement::TryStatement(try_) => {
                    current = self.try_statement(try_, current, handler)?;
                }
                _ => current = self.await_step(statement, current, handler)?,
            }
        }
        if let Some(to) = end {
            self.states[current].next = Transfer::Jump(to);
        }
        Ok(())
    }

    fn hook_binding(&self, expression: &Expression) -> Option<SymbolId> {
        let Expression::Identifier(id) = expression else {
            return None;
        };
        let symbol = self
            .semantic
            .scoping()
            .get_reference(id.reference_id.get()?)
            .symbol_id()?;
        self.hook_bindings.contains(&symbol).then_some(symbol)
    }

    fn effect_name(&self, call: &CallExpression) -> Option<&str> {
        if call.optional {
            return None;
        }
        match &call.callee {
            Expression::Identifier(id) => {
                let symbol = self
                    .semantic
                    .scoping()
                    .get_reference(id.reference_id.get()?)
                    .symbol_id()?;
                self.effects.get(&symbol).map(String::as_str)
            }
            Expression::StaticMemberExpression(member)
                if !member.optional && member.property.name == "create" =>
            {
                let Expression::Identifier(id) = &member.object else {
                    return None;
                };
                let symbol = self
                    .semantic
                    .scoping()
                    .get_reference(id.reference_id.get()?)
                    .symbol_id()?;
                (self.effects.get(&symbol)?.as_str() == "@workflow/typed-hook")
                    .then_some("@workflow/hook")
            }
            _ => None,
        }
    }

    fn hook_options(
        &mut self,
        call: &'a CallExpression<'a>,
        state: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        match call.arguments.as_slice() {
            [] => Ok((state, self.save_value(state, "{}".to_string(), &[]))),
            [argument] => self.expression(
                argument.as_expression().ok_or_else(|| {
                    unsupported(argument.span(), "spread hook options are unsupported")
                })?,
                state,
                handler,
            ),
            _ => Err(unsupported(call.span, "expected one hook options argument")),
        }
    }

    fn open_hook_binding(
        &mut self,
        statement: &'a Statement<'a>,
        state: StateId,
        handler: Option<StateId>,
    ) -> Result<Option<StateId>, Diagnostic> {
        let Statement::VariableDeclaration(declarations) = statement else {
            return Ok(None);
        };
        let [declaration] = declarations.declarations.as_slice() else {
            return Ok(None);
        };
        let Some(Expression::CallExpression(call)) = &declaration.init else {
            return Ok(None);
        };
        if self.effect_name(call) != Some("@workflow/hook") {
            return Ok(None);
        }
        let BindingPattern::BindingIdentifier(binding) = &declaration.id else {
            if self.eager_parallel {
                return Ok(None);
            }
            return Err(unsupported(
                declaration.span,
                "use a simple const binding for a durable hook",
            ));
        };
        if declarations.kind != VariableDeclarationKind::Const {
            if self.eager_parallel {
                return Ok(None);
            }
            return Err(unsupported(
                declarations.span,
                "use const for hooks used by an iterator",
            ));
        }
        let symbol = binding.symbol_id.get().expect("resolved hook binding");
        // In Vercel mode, only lower `const hook = createHook(...)` into a
        // correlation-ID string binding (`Transfer::OpenHook`) when every
        // reference to `hook` is a structured hook-binding operation (`await
        // hook`, `for await (... of hook)`, or `await hook.getConflict()`).
        // If the workflow reads `hook.token`, calls `hook.dispose()`, calls
        // `hook.then(...)`, or uses `hook[Symbol.asyncIterator]()`, keep the
        // real `Hook` object from `createHook(...)`.
        if self.eager_parallel {
            let scoping = self.semantic.scoping();
            let refs = scoping.get_resolved_reference_ids(symbol);
            let all_structured = !refs.is_empty()
                && refs.iter().all(|ref_id| {
                    let node_id = scoping.get_reference(*ref_id).node_id();
                    let ref_span = self.semantic.nodes().kind(node_id).span();
                    let parent_id = self.semantic.nodes().parent_id(node_id);
                    match self.semantic.nodes().kind(parent_id) {
                        AstKind::ForOfStatement(loop_) if loop_.r#await => {
                            loop_.right.span() == ref_span
                        }
                        AstKind::AwaitExpression(awaited) => awaited.argument.span() == ref_span,
                        AstKind::StaticMemberExpression(member)
                            if !member.optional && member.property.name == "getConflict" =>
                        {
                            let call_id = self.semantic.nodes().parent_id(parent_id);
                            let await_id = self.semantic.nodes().parent_id(call_id);
                            matches!(
                                (
                                    self.semantic.nodes().kind(call_id),
                                    self.semantic.nodes().kind(await_id),
                                ),
                                (
                                    AstKind::CallExpression(c),
                                    AstKind::AwaitExpression(_)
                                ) if !c.optional
                                    && c.arguments.is_empty()
                                    && c.callee.span() == member.span
                            )
                        }
                        _ => false,
                    }
                });
            if !all_structured {
                return Ok(None);
            }
        }
        self.step_name(call)?;
        self.hook_bindings.insert(symbol);
        let (state, options) = self.hook_options(call, state, handler)?;
        let resume = self.state(handler);
        self.states[state].uses.insert(options);
        self.states[state].next = Transfer::OpenHook {
            options: self.bindings[&options].name.clone(),
            resume,
        };
        let reply = self.reply();
        let name = self.bindings[&symbol].name.clone();
        self.states[resume].defs.insert(symbol);
        self.states[resume].code.push(format!(
            "if (!{reply}.ok) throw {reply}.error; const {name} = {reply}.value;"
        ));
        Ok(Some(resume))
    }

    fn hook_loop(
        &mut self,
        loop_: &'a ForOfStatement<'a>,
        from: StateId,
        handler: Option<StateId>,
    ) -> Result<StateId, Diagnostic> {
        let ForStatementLeft::VariableDeclaration(left) = &loop_.left else {
            return Err(unsupported(
                loop_.left.span(),
                "hook iteration requires a lexical payload declaration",
            ));
        };
        let [declaration] = left.declarations.as_slice() else {
            return Err(unsupported(
                left.span,
                "expected one hook payload declaration",
            ));
        };
        if !matches!(
            left.kind,
            VariableDeclarationKind::Const | VariableDeclarationKind::Let
        ) {
            return Err(unsupported(
                left.span,
                "use let or const for the hook payload",
            ));
        }
        let is_structured_hook = self.hook_binding(&loop_.right).is_some()
            || matches!(
                &loop_.right,
                Expression::CallExpression(call) if self.effect_name(call) == Some("@workflow/hook")
            );
        if !is_structured_hook {
            if !self.eager_parallel {
                return Err(unsupported(
                    loop_.right.span(),
                    "for-await requires a createHook(...) iterator",
                ));
            }
            let (from, rhs) = self.expression(&loop_.right, from, handler)?;
            let rhs_name = self.bindings[&rhs].name.clone();
            let iter = self.save_value(
                from,
                format!(
                    "({rhs_name}[Symbol.asyncIterator] ? {rhs_name}[Symbol.asyncIterator]() : {rhs_name}[Symbol.iterator]())"
                ),
                &[rhs],
            );
            let iter_name = self.bindings[&iter].name.clone();
            let poll = self.state(handler);
            let reply = self.state(handler);
            let body = self.state(handler);
            let after = self.state(handler);
            self.states[from].next = Transfer::Jump(poll);
            let next_fn = self.save_value(poll, format!("{iter_name}.next"), &[iter]);
            self.states[poll].uses.insert(iter);
            self.states[poll].uses.insert(next_fn);
            self.states[poll].next = Transfer::DynamicCall {
                callee: self.bindings[&next_fn].name.clone(),
                receiver: iter_name,
                args: "[]".to_string(),
                resume: reply,
            };
            let returned = self.reply();
            self.states[reply]
                .code
                .push(format!("if (!{returned}.ok) throw {returned}.error;"));
            let item = self.save_value(reply, format!("{returned}.value"), &[]);
            self.states[reply].next = Transfer::Branch {
                test: format!("{}.done", self.bindings[&item].name),
                yes: after,
                no: body,
            };
            let pattern = declaration.id.span();
            self.observe(body, pattern);
            self.states[body].uses.insert(item);
            let keyword = if left.kind == VariableDeclarationKind::Const {
                "const"
            } else {
                "let"
            };
            let binding = self.render(pattern);
            let is_boxed = match &declaration.id {
                BindingPattern::BindingIdentifier(id) => id
                    .symbol_id
                    .get()
                    .and_then(|sym| self.bindings.get(&sym))
                    .is_some_and(|b| b.boxed),
                _ => false,
            };
            if is_boxed {
                self.states[body].code.push(format!(
                    "{keyword} {binding} = {{ v: {}.value }};",
                    self.bindings[&item].name
                ));
            } else {
                self.states[body].code.push(format!(
                    "{keyword} {binding} = {}.value;",
                    self.bindings[&item].name
                ));
            }
            self.loop_body(&loop_.body, body, after, poll, handler)?;
            return Ok(after);
        }
        let (from, handle, options) = if let Some(hook) = self.hook_binding(&loop_.right) {
            self.awaited_references.insert(loop_.right.span().start);
            let handle = self.save_value(from, self.bindings[&hook].name.clone(), &[hook]);
            (from, handle, None)
        } else {
            let Expression::CallExpression(call) = &loop_.right else {
                unreachable!()
            };
            self.step_name(call)?;
            let (from, options) = self.hook_options(call, from, handler)?;
            let handle = self.save_value(from, "null".to_string(), &[]);
            (from, handle, Some(options))
        };
        let poll = self.state(handler);
        let reply = self.state(handler);
        let body = self.state(handler);
        let after = self.state(handler);
        self.states[from].next = Transfer::Jump(poll);
        self.states[poll].uses.insert(handle);
        self.states[poll].uses.extend(options);
        let options = options.map_or("void 0", |slot| self.bindings[&slot].name.as_str());
        self.states[poll].next = Transfer::Step {
            name: "@workflow/hook-next".to_string(),
            args: format!("[{}, {options}]", self.bindings[&handle].name),
            parallel: None,
            helper: false,
            resume: reply,
        };
        let returned = self.reply();
        self.states[reply]
            .code
            .push(format!("if (!{returned}.ok) throw {returned}.error;"));
        self.define_value(reply, handle, format!("{returned}.value.handle"), &[]);
        let item = self.save_value(reply, format!("{returned}.value"), &[]);
        self.states[reply].next = Transfer::Branch {
            test: format!("{}.done", self.bindings[&item].name),
            yes: after,
            no: body,
        };
        let pattern = declaration.id.span();
        self.observe(body, pattern);
        self.states[body].uses.insert(item);
        let keyword = if left.kind == VariableDeclarationKind::Const {
            "const"
        } else {
            "let"
        };
        let binding = self.render(pattern);
        self.states[body].code.push(format!(
            "{keyword} {binding} = {}.value;",
            self.bindings[&item].name
        ));
        self.loop_body(&loop_.body, body, after, poll, handler)?;
        Ok(after)
    }

    fn loop_body(
        &mut self,
        statement: &'a Statement<'a>,
        body: StateId,
        break_to: StateId,
        continue_to: StateId,
        handler: Option<StateId>,
    ) -> Result<(), Diagnostic> {
        let outer = self.loop_targets.replace(LoopTargets {
            break_to,
            continue_to,
            on_return: self.on_return,
        });
        let result = self.list(
            std::slice::from_ref(statement),
            body,
            Some(continue_to),
            handler,
        );
        self.loop_targets = outer;
        result
    }

    fn loop_jump(
        &mut self,
        current: StateId,
        span: Span,
        continuing: bool,
    ) -> Result<(), Diagnostic> {
        let target = self
            .loop_targets
            .ok_or_else(|| unsupported(span, "unbound workflow loop jump"))?;
        if target.on_return != self.on_return {
            return Err(unsupported(
                span,
                "break or continue across finally is unsupported",
            ));
        }
        self.states[current].next = Transfer::Jump(if continuing {
            target.continue_to
        } else {
            target.break_to
        });
        Ok(())
    }

    fn synthetic(&mut self) -> SymbolId {
        let index = self.next_synthetic;
        self.next_synthetic += 1;
        let symbol = SymbolId::new(index);
        self.bindings.insert(
            symbol,
            Binding {
                span: Span::default(),
                name: format!("{}completion{index}", self.prefix),
                refs: Vec::new(),
                mutable: false,
                boxed: false,
            },
        );
        symbol
    }

    fn try_statement(
        &mut self,
        node: &'a TryStatement<'a>,
        from: StateId,
        handler: Option<StateId>,
    ) -> Result<StateId, Diagnostic> {
        let after = self.state(handler);
        let outer_return = self.on_return;
        let outer_loop = self.loop_targets;
        let mut normal = after;
        let mut exceptional = handler;
        if let Some(finalizer) = &node.finalizer {
            normal = self.state(handler);
            self.list(&finalizer.body, normal, Some(after), handler)?;

            let returned = self.synthetic();
            let return_entry = self.state(handler);
            let return_exit = self.state(handler);
            self.states[return_exit].uses.insert(returned);
            self.states[return_exit].returns = true;
            self.states[return_exit].code.push(format!(
                "return {}returnValue({});",
                self.prefix, self.bindings[&returned].name
            ));
            self.list(&finalizer.body, return_entry, Some(return_exit), handler)?;

            let thrown = self.synthetic();
            let throw_entry = self.state(handler);
            let throw_exit = self.state(handler);
            let reply = self.reply();
            self.states[throw_entry].defs.insert(thrown);
            self.states[throw_entry].code.push(format!(
                "const {} = {reply}.error;",
                self.bindings[&thrown].name
            ));
            self.states[throw_exit].uses.insert(thrown);
            self.states[throw_exit]
                .code
                .push(format!("throw {};", self.bindings[&thrown].name));
            self.list(&finalizer.body, throw_entry, Some(throw_exit), handler)?;
            let return_target = Some((return_entry, returned));
            if let Some(targets) = outer_loop {
                let break_to = self.state(handler);
                let continue_to = self.state(handler);
                self.list(&finalizer.body, break_to, Some(targets.break_to), handler)?;
                self.list(
                    &finalizer.body,
                    continue_to,
                    Some(targets.continue_to),
                    handler,
                )?;
                self.loop_targets = Some(LoopTargets {
                    break_to,
                    continue_to,
                    on_return: return_target,
                });
            }
            self.on_return = return_target;
            exceptional = Some(throw_entry);
        }

        let catch = node.handler.as_ref().map(|_| self.state(exceptional));
        let try_entry = self.state(catch.or(exceptional));
        self.states[from].next = Transfer::Jump(try_entry);
        self.list(
            &node.block.body,
            try_entry,
            Some(normal),
            catch.or(exceptional),
        )?;
        if let (Some(clause), Some(entry)) = (&node.handler, catch) {
            if let Some(param) = &clause.param {
                let span = param.pattern.span();
                self.observe(entry, span);
                let binding = self.render(span);
                let reply = self.reply();
                let is_boxed = match &param.pattern {
                    BindingPattern::BindingIdentifier(id) => id
                        .symbol_id
                        .get()
                        .and_then(|sym| self.bindings.get(&sym))
                        .is_some_and(|b| b.boxed),
                    _ => false,
                };
                if is_boxed {
                    self.states[entry]
                        .code
                        .push(format!("const {binding} = {{ v: {reply}.error }};"));
                } else {
                    self.states[entry]
                        .code
                        .push(format!("let {binding} = {reply}.error;"));
                }
            }
            self.list(&clause.body.body, entry, Some(normal), exceptional)?;
        }
        self.on_return = outer_return;
        self.loop_targets = outer_loop;
        Ok(after)
    }

    fn branch(
        &mut self,
        from: StateId,
        condition: &'a Expression<'a>,
        yes: StateId,
        no: StateId,
    ) -> Result<(), Diagnostic> {
        let handler = self.states[from].handler;
        let (from, result) = self.expression(condition, from, handler)?;
        self.states[from].uses.insert(result);
        self.states[from].next = Transfer::Branch {
            test: self.bindings[&result].name.clone(),
            yes,
            no,
        };
        Ok(())
    }

    fn save_value(&mut self, state: StateId, expression: String, inputs: &[SymbolId]) -> SymbolId {
        let slot = self.synthetic();
        self.define_value(state, slot, expression, inputs);
        slot
    }

    fn define_value(
        &mut self,
        state: StateId,
        slot: SymbolId,
        expression: String,
        inputs: &[SymbolId],
    ) {
        let state = &mut self.states[state];
        state.uses.extend(inputs.iter().copied());
        state.defs.insert(slot);
        let name = &self.bindings[&slot].name;
        state.code.push(format!("const {name} = ({expression});"));
    }

    fn expression(
        &mut self,
        expression: &'a Expression<'a>,
        state: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        let mut info = Syntax::default();
        info.visit_expression(expression);
        if !info.suspension {
            self.observe(state, expression.span());
            let source = self.render(expression.span());
            return Ok((state, self.save_value(state, source, &[])));
        }
        match expression {
            Expression::AwaitExpression(awaited) => self.await_value(awaited, state, handler),
            Expression::YieldExpression(yield_expr) if !yield_expr.delegate => {
                let (current, value) = if let Some(arg) = &yield_expr.argument {
                    let (next, slot) = self.expression(arg, state, handler)?;
                    self.states[next].uses.insert(slot);
                    (next, self.bindings[&slot].name.clone())
                } else {
                    (state, "void 0".to_string())
                };
                let resume = self.state(handler);
                self.states[current].next = Transfer::Yield { value, resume };
                let reply = self.reply();
                self.states[resume]
                    .code
                    .push(format!("if (!{reply}.ok) throw {reply}.error;"));
                let received = self.save_value(resume, format!("{reply}.value"), &[]);
                Ok((resume, received))
            }
            Expression::ParenthesizedExpression(expr) => {
                self.expression(&expr.expression, state, handler)
            }
            Expression::BinaryExpression(expr) => {
                let (state, left) = self.expression(&expr.left, state, handler)?;
                let (state, right) = self.expression(&expr.right, state, handler)?;
                let code = format!(
                    "{} {} {}",
                    self.bindings[&left].name,
                    expr.operator.as_str(),
                    self.bindings[&right].name
                );
                Ok((state, self.save_value(state, code, &[left, right])))
            }
            Expression::UnaryExpression(expr) if expr.operator.as_str() != "delete" => {
                let (state, value) = self.expression(&expr.argument, state, handler)?;
                let code = format!("{} {}", expr.operator.as_str(), self.bindings[&value].name);
                Ok((state, self.save_value(state, code, &[value])))
            }
            Expression::ConditionalExpression(expr) => {
                let (test, condition) = self.expression(&expr.test, state, handler)?;
                let yes = self.state(handler);
                let no = self.state(handler);
                let join = self.state(handler);
                let result = self.synthetic();
                self.states[test].uses.insert(condition);
                self.states[test].next = Transfer::Branch {
                    test: self.bindings[&condition].name.clone(),
                    yes,
                    no,
                };
                for (branch, expr) in [(yes, &expr.consequent), (no, &expr.alternate)] {
                    let (state, value) = self.expression(expr, branch, handler)?;
                    self.define_value(state, result, self.bindings[&value].name.clone(), &[value]);
                    self.states[state].next = Transfer::Jump(join);
                }
                Ok((join, result))
            }
            Expression::LogicalExpression(expr) => {
                let (from, left) = self.expression(&expr.left, state, handler)?;
                let right = self.state(handler);
                let short = self.state(handler);
                let join = self.state(handler);
                let result = self.synthetic();
                let name = self.bindings[&left].name.clone();
                let test = match expr.operator.as_str() {
                    "&&" => name.clone(),
                    "||" => format!("!{name}"),
                    "??" => format!("{name} === null || {name} === void 0"),
                    _ => unreachable!(),
                };
                self.states[from].uses.insert(left);
                self.states[from].next = Transfer::Branch {
                    test,
                    yes: right,
                    no: short,
                };
                self.define_value(short, result, name, &[left]);
                self.states[short].next = Transfer::Jump(join);
                let (right, value) = self.expression(&expr.right, right, handler)?;
                self.define_value(right, result, self.bindings[&value].name.clone(), &[value]);
                self.states[right].next = Transfer::Jump(join);
                Ok((join, result))
            }
            Expression::SequenceExpression(expr) => {
                let mut result = None;
                let mut state = state;
                for expression in &expr.expressions {
                    let (next, value) = self.expression(expression, state, handler)?;
                    state = next;
                    result = Some(value);
                }
                Ok((state, result.expect("parser requires a nonempty sequence")))
            }
            Expression::AssignmentExpression(expr)
                if matches!(
                    expr.left,
                    AssignmentTarget::AssignmentTargetIdentifier(_)
                        | AssignmentTarget::StaticMemberExpression(_)
                        | AssignmentTarget::ComputedMemberExpression(_)
                ) =>
            {
                self.assignment_expression(expr, state, handler)
            }
            Expression::StaticMemberExpression(expr) if !expr.optional => {
                let (state, object) = self.expression(&expr.object, state, handler)?;
                let code = format!(
                    "{}.{}",
                    self.bindings[&object].name,
                    self.source(expr.property.span)
                );
                Ok((state, self.save_value(state, code, &[object])))
            }
            Expression::ComputedMemberExpression(expr) if !expr.optional => {
                let (state, object) = self.expression(&expr.object, state, handler)?;
                let (state, key) = self.expression(&expr.expression, state, handler)?;
                let code = format!(
                    "{}[{}]",
                    self.bindings[&object].name, self.bindings[&key].name
                );
                Ok((state, self.save_value(state, code, &[object, key])))
            }
            Expression::CallExpression(call) if !call.optional => {
                self.call_expression(call, state, handler)
            }
            Expression::TemplateLiteral(template) => {
                self.template_expression(template, state, handler)
            }
            Expression::ArrayExpression(array) => self.array_expression(array, state, handler),
            Expression::ObjectExpression(object) => self.object_expression(object, state, handler),
            _ => Err(unsupported(
                expression.span(),
                "unsupported suspension in this expression",
            )),
        }
    }

    fn assignment_expression(
        &mut self,
        expression: &'a AssignmentExpression<'a>,
        state: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        let operator = expression.operator.as_str();
        match &expression.left {
            AssignmentTarget::StaticMemberExpression(member) if operator == "=" && !member.optional => {
                let (state, obj) = self.expression(&member.object, state, handler)?;
                let (state, value) = self.expression(&expression.right, state, handler)?;
                let prop = self.source(member.property.span);
                let code = format!(
                    "{}.{prop} = {}",
                    self.bindings[&obj].name, self.bindings[&value].name
                );
                return Ok((state, self.save_value(state, code, &[obj, value])));
            }
            AssignmentTarget::ComputedMemberExpression(member) if operator == "=" && !member.optional => {
                let (state, obj) = self.expression(&member.object, state, handler)?;
                let (state, key) = self.expression(&member.expression, state, handler)?;
                let (state, value) = self.expression(&expression.right, state, handler)?;
                let code = format!(
                    "{}[{}] = {}",
                    self.bindings[&obj].name, self.bindings[&key].name, self.bindings[&value].name
                );
                return Ok((state, self.save_value(state, code, &[obj, key, value])));
            }
            AssignmentTarget::AssignmentTargetIdentifier(_) => {}
            _ => {
                return Err(unsupported(
                    expression.span,
                    "unsupported suspension in this expression",
                ));
            }
        }
        let span = expression.left.span();
        let target = self.render(span);
        if operator == "=" {
            let (state, value) = self.expression(&expression.right, state, handler)?;
            self.observe(state, span);
            let code = format!("{target} = {}", self.bindings[&value].name);
            return Ok((state, self.save_value(state, code, &[value])));
        }
        self.observe(state, span);
        let old = self.save_value(state, target.clone(), &[]);
        let previous = self.bindings[&old].name.clone();
        if matches!(operator, "&&=" | "||=" | "??=") {
            let update = self.state(handler);
            let short = self.state(handler);
            let join = self.state(handler);
            let result = self.synthetic();
            let test = match operator {
                "&&=" => previous.clone(),
                "||=" => format!("!{previous}"),
                _ => format!("{previous} === null || {previous} === void 0"),
            };
            self.states[state].uses.insert(old);
            self.states[state].next = Transfer::Branch {
                test,
                yes: update,
                no: short,
            };
            self.define_value(short, result, previous, &[old]);
            self.states[short].next = Transfer::Jump(join);
            let (update, next) = self.expression(&expression.right, update, handler)?;
            self.observe(update, span);
            self.define_value(
                update,
                result,
                format!("{target} = {}", self.bindings[&next].name),
                &[next],
            );
            self.states[update].next = Transfer::Jump(join);
            return Ok((join, result));
        }
        let (state, value) = self.expression(&expression.right, state, handler)?;
        self.observe(state, span);
        let op = operator
            .strip_suffix('=')
            .expect("assignment operator ends in '='");
        let code = format!("{target} = {previous} {op} {}", self.bindings[&value].name);
        Ok((state, self.save_value(state, code, &[old, value])))
    }

    fn call_expression(
        &mut self,
        call: &'a CallExpression<'a>,
        state: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        let mut arguments = Syntax::default();
        for arg in &call.arguments {
            arguments.visit_argument(arg);
        }
        let mut target = &call.callee;
        while let Expression::ParenthesizedExpression(group) = target {
            target = &group.expression;
        }
        let (mut state, callee, receiver, mut inputs) = match target {
            Expression::StaticMemberExpression(member) if !member.optional => {
                let (state, receiver) = self.expression(&member.object, state, handler)?;
                let callee = format!(
                    "{}.{}",
                    self.bindings[&receiver].name,
                    self.source(member.property.span)
                );
                (state, callee, Some(receiver), vec![receiver])
            }
            Expression::ComputedMemberExpression(member) if !member.optional => {
                let (state, receiver) = self.expression(&member.object, state, handler)?;
                let (state, key) = self.expression(&member.expression, state, handler)?;
                let callee = format!(
                    "{}[{}]",
                    self.bindings[&receiver].name, self.bindings[&key].name
                );
                (state, callee, Some(receiver), vec![receiver, key])
            }
            expression => {
                let (state, slot) = self.expression(expression, state, handler)?;
                (state, self.bindings[&slot].name.clone(), None, vec![slot])
            }
        };
        if !arguments.suspension {
            let rendered = call
                .arguments
                .iter()
                .map(|argument| {
                    self.observe(state, argument.span());
                    self.render(argument.span())
                })
                .collect::<Vec<_>>()
                .join(", ");
            return Ok((
                state,
                self.save_value(state, format!("{callee}({rendered})"), &inputs),
            ));
        }

        // Resolve the callable before evaluating a suspending argument. A
        // native method may be uncheckpointable, but rereading it after the
        // await would change the language's evaluation order.
        let function = self.save_value(state, callee, &inputs);
        inputs.clear();
        inputs.push(function);
        inputs.extend(receiver);
        let mut rendered = Vec::new();
        for argument in &call.arguments {
            let (next, value, spread) = self.argument_value(argument, state, handler)?;
            state = next;
            inputs.push(value);
            rendered.push(format!("{spread}{}", self.bindings[&value].name));
        }
        let function = &self.bindings[&function].name;
        let args = rendered.join(", ");
        let code = if let Some(receiver) = receiver {
            format!(
                "Reflect.apply({function}, {}, [{args}])",
                self.bindings[&receiver].name
            )
        } else {
            format!("{function}({args})")
        };
        Ok((state, self.save_value(state, code, &inputs)))
    }

    fn argument_value(
        &mut self,
        argument: &'a Argument<'a>,
        state: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId, &'static str), Diagnostic> {
        match argument {
            Argument::SpreadElement(element) => {
                let (next, value) = self.expression(&element.argument, state, handler)?;
                let copied = self.save_value(
                    next,
                    format!("[...{}]", self.bindings[&value].name),
                    &[value],
                );
                Ok((next, copied, "..."))
            }
            _ => {
                let (next, value) = self.expression(
                    argument.as_expression().expect("call argument expression"),
                    state,
                    handler,
                )?;
                Ok((next, value, ""))
            }
        }
    }

    fn template_expression(
        &mut self,
        template: &'a TemplateLiteral<'a>,
        mut state: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        let tick = char::from(96);
        let mut parts = vec![format!("{tick}{}{tick}", template.quasis[0].value.raw)];
        let mut inputs = Vec::new();
        for (index, expression) in template.expressions.iter().enumerate() {
            let (next, value) = self.expression(expression, state, handler)?;
            state = next;
            // String coercion of an interpolation belongs before evaluation
            // of the next interpolation, which may suspend.
            let name = &self.bindings[&value].name;
            let rendered = self.save_value(state, format!("{tick}${{{name}}}{tick}"), &[value]);
            parts.push(self.bindings[&rendered].name.clone());
            parts.push(format!(
                "{tick}{}{tick}",
                template.quasis[index + 1].value.raw
            ));
            inputs.push(rendered);
        }
        Ok((state, self.save_value(state, parts.join(" + "), &inputs)))
    }

    fn array_expression(
        &mut self,
        array: &'a ArrayExpression<'a>,
        mut state: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        let mut inputs = Vec::new();
        let mut values = Vec::new();
        for element in &array.elements {
            match element {
                ArrayExpressionElement::Elision(_) => values.push(String::new()),
                ArrayExpressionElement::SpreadElement(spread) => {
                    let (next, value) = self.expression(&spread.argument, state, handler)?;
                    state = next;
                    let code = format!("[...{}]", self.bindings[&value].name);
                    let copied = self.save_value(state, code, &[value]);
                    inputs.push(copied);
                    values.push(format!("...{}", self.bindings[&copied].name));
                }
                _ => {
                    let (next, value) = self.expression(
                        element.as_expression().expect("array expression"),
                        state,
                        handler,
                    )?;
                    state = next;
                    inputs.push(value);
                    values.push(self.bindings[&value].name.clone());
                }
            }
        }
        let trailing = if values.last().is_some_and(String::is_empty) {
            ","
        } else {
            ""
        };
        let code = format!("[{}{trailing}]", values.join(", "));
        Ok((state, self.save_value(state, code, &inputs)))
    }

    fn object_expression(
        &mut self,
        object: &'a ObjectExpression<'a>,
        mut state: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        let mut inputs = Vec::new();
        let mut properties = Vec::new();
        for property in &object.properties {
            match property {
                ObjectPropertyKind::SpreadProperty(spread) => {
                    let (next, value) = self.expression(&spread.argument, state, handler)?;
                    state = next;
                    let copied = self.save_value(
                        state,
                        format!("{{...{}}}", self.bindings[&value].name),
                        &[value],
                    );
                    inputs.push(copied);
                    properties.push(format!("...{}", self.bindings[&copied].name));
                }
                ObjectPropertyKind::ObjectProperty(property) => {
                    if property.method || !matches!(property.kind, PropertyKind::Init) {
                        return Err(unsupported(
                            property.span,
                            "methods in a suspending object literal are unsupported",
                        ));
                    }
                    let key = if property.computed {
                        let expression = property.key.as_expression().ok_or_else(|| {
                            unsupported(property.key.span(), "unsupported computed key")
                        })?;
                        let (next, value) = self.expression(expression, state, handler)?;
                        state = next;
                        // A record literal invokes ToPropertyKey before its
                        // value is evaluated. Keep the coerced primitive.
                        let code = format!(
                            "Reflect.ownKeys({{[{}]: null}})[0]",
                            self.bindings[&value].name
                        );
                        let converted = self.save_value(state, code, &[value]);
                        inputs.push(converted);
                        format!("[{}]", self.bindings[&converted].name)
                    } else if property.shorthand {
                        let PropertyKey::StaticIdentifier(identifier) = &property.key else {
                            return Err(unsupported(
                                property.span,
                                "unexpected shorthand property",
                            ));
                        };
                        format!("[{}]", quote(identifier.name.as_str()))
                    } else {
                        self.source(property.key.span()).to_string()
                    };
                    let (next, value) = if property.shorthand
                        && let Expression::Identifier(id) = &property.value
                    {
                        if let Some(sym) = id
                            .reference_id
                            .get()
                            .and_then(|r| self.semantic.scoping().get_reference(r).symbol_id())
                            && let Some(binding) = self.bindings.get(&sym)
                        {
                            let expr = if binding.boxed {
                                format!("{}.v", binding.name)
                            } else {
                                binding.name.clone()
                            };
                            let slot = self.save_value(state, expr, &[sym]);
                            (state, slot)
                        } else {
                            let slot =
                                self.save_value(state, self.source(id.span).to_string(), &[]);
                            (state, slot)
                        }
                    } else {
                        self.expression(&property.value, state, handler)?
                    };
                    state = next;
                    inputs.push(value);
                    properties.push(format!("{key}: {}", self.bindings[&value].name));
                }
            }
        }
        let code = format!("{{{}}}", properties.join(", "));
        Ok((state, self.save_value(state, code, &inputs)))
    }

    fn await_step(
        &mut self,
        statement: &'a Statement<'a>,
        state: StateId,
        handler: Option<StateId>,
    ) -> Result<StateId, Diagnostic> {
        match statement {
            Statement::ExpressionStatement(statement) => self
                .expression(&statement.expression, state, handler)
                .map(|(state, _)| state),
            Statement::ThrowStatement(statement) => {
                let (state, value) = self.expression(&statement.argument, state, handler)?;
                self.states[state].uses.insert(value);
                self.states[state]
                    .code
                    .push(format!("throw {};", self.bindings[&value].name));
                Ok(state)
            }
            Statement::ReturnStatement(statement) => {
                let (state, value) = self.expression(
                    statement
                        .argument
                        .as_ref()
                        .expect("suspending return value"),
                    state,
                    handler,
                )?;
                self.states[state].uses.insert(value);
                self.states[state].returns = true;
                self.states[state].code.push(format!(
                    "return {}returnValue({});",
                    self.prefix, self.bindings[&value].name
                ));
                Ok(state)
            }
            Statement::VariableDeclaration(declaration) => {
                self.variable_declaration(declaration, state, handler)
            }
            _ => Err(unsupported(
                statement.span(),
                "unsupported suspension in this statement",
            )),
        }
    }

    fn variable_declaration(
        &mut self,
        declaration: &'a VariableDeclaration<'a>,
        mut state: StateId,
        handler: Option<StateId>,
    ) -> Result<StateId, Diagnostic> {
        for decl in &declaration.declarations {
            let is_boxed = match &decl.id {
                BindingPattern::BindingIdentifier(id) => id
                    .symbol_id
                    .get()
                    .and_then(|sym| self.bindings.get(&sym))
                    .is_some_and(|b| b.boxed),
                _ => false,
            };
            let keyword = if declaration.kind == VariableDeclarationKind::Const || is_boxed {
                "const"
            } else {
                "let"
            };
            let let_value = if let Some(init) = &decl.init {
                let (next, value) = self.expression(init, state, handler)?;
                state = next;
                self.states[state].uses.insert(value);
                if is_boxed {
                    format!(" = {{ v: {} }}", self.bindings[&value].name)
                } else {
                    format!(" = {}", self.bindings[&value].name)
                }
            } else if is_boxed {
                " = { v: void 0 }".to_string()
            } else {
                String::new()
            };
            self.observe(state, decl.id.span());
            let name = self.render(decl.id.span());
            self.states[state]
                .code
                .push(format!("{keyword} {name}{let_value};"));
        }
        Ok(state)
    }

    fn dynamic_await_call(
        &mut self,
        call: &'a CallExpression<'a>,
        awaited: &'a AwaitExpression<'a>,
        current: StateId,
        handler: Option<StateId>,
        diagnostic: Diagnostic,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        if !self.eager_parallel || call.optional {
            return self.native_await(awaited, current, handler, diagnostic);
        }
        // Check that neither callee nor arguments reference lowered hook_bindings
        // or helper_aliases (which are strings rather than real JS objects).
        let call_state = self.state(handler);
        self.observe(call_state, call.span);
        let uses = &self.states[call_state].uses;
        if !self.hook_bindings.is_disjoint(uses)
            || self
                .helper_aliases
                .keys()
                .any(|symbol| uses.contains(symbol))
        {
            return self.native_await(awaited, current, handler, diagnostic);
        }
        self.states[call_state].uses.clear();
        self.states[call_state].defs.clear();
        self.states[current].next = Transfer::Jump(call_state);
        let mut at = call_state;
        let (callee_expr, receiver_expr) = match &call.callee {
            Expression::StaticMemberExpression(member) if !member.optional => {
                let (next, recv) = self.expression(&member.object, at, handler)?;
                at = next;
                let recv_name = self.bindings[&recv].name.clone();
                let prop = self.source(member.property.span);
                let callee = self.save_value(at, format!("{recv_name}.{prop}"), &[recv]);
                self.states[at].uses.insert(recv);
                self.states[at].uses.insert(callee);
                (self.bindings[&callee].name.clone(), recv_name)
            }
            Expression::ComputedMemberExpression(member) if !member.optional => {
                let (next, recv) = self.expression(&member.object, at, handler)?;
                let (next, prop) = self.expression(&member.expression, next, handler)?;
                at = next;
                let recv_name = self.bindings[&recv].name.clone();
                let prop_name = self.bindings[&prop].name.clone();
                let callee = self.save_value(at, format!("{recv_name}[{prop_name}]"), &[recv, prop]);
                self.states[at].uses.insert(recv);
                self.states[at].uses.insert(callee);
                (self.bindings[&callee].name.clone(), recv_name)
            }
            other => {
                let (next, fn_val) = self.expression(other, at, handler)?;
                at = next;
                self.states[at].uses.insert(fn_val);
                (self.bindings[&fn_val].name.clone(), "void 0".to_string())
            }
        };
        let mut args = Vec::new();
        let mut inputs = Vec::new();
        for argument in &call.arguments {
            let (next, value, spread) = self.argument_value(argument, at, handler)?;
            at = next;
            inputs.push(value);
            args.push(format!("{spread}{}", self.bindings[&value].name));
        }
        self.states[at].uses.extend(inputs);
        let resume = self.state(handler);
        self.states[at].next = Transfer::DynamicCall {
            callee: callee_expr,
            receiver: receiver_expr,
            args: format!("[{}]", args.join(", ")),
            resume,
        };
        let reply = self.reply();
        self.states[resume]
            .code
            .push(format!("if (!{reply}.ok) throw {reply}.error;"));
        let value = self.save_value(resume, format!("{reply}.value"), &[]);
        Ok((resume, value))
    }

    fn native_await(
        &mut self,
        awaited: &'a AwaitExpression<'a>,
        current: StateId,
        handler: Option<StateId>,
        diagnostic: Diagnostic,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        if !self.eager_parallel {
            return Err(diagnostic);
        }
        let region = self.state(handler);
        let after = self.state(handler);
        self.observe(region, awaited.span);
        let uses = &self.states[region].uses;
        if !self.hook_bindings.is_disjoint(uses)
            || self
                .helper_aliases
                .keys()
                .any(|symbol| uses.contains(symbol))
        {
            return Err(diagnostic);
        }
        let result = self.synthetic();
        self.states[region].defs.insert(result);
        self.replay_spans.push(awaited.span);
        self.states[current].next = Transfer::Jump(region);
        self.states[region].next = Transfer::NativeRegion {
            code: format!(
                "const {} = {};",
                self.bindings[&result].name,
                self.render(awaited.span)
            ),
            after,
            scope_tail: false,
        };
        Ok((after, result))
    }

    fn await_value(
        &mut self,
        awaited: &'a AwaitExpression<'a>,
        mut current: StateId,
        handler: Option<StateId>,
    ) -> Result<(StateId, SymbolId), Diagnostic> {
        if let Some(hook) = self.hook_binding(&awaited.argument) {
            self.awaited_references
                .insert(awaited.argument.span().start);
            let resume = self.state(handler);
            self.states[current].uses.insert(hook);
            self.states[current].next = Transfer::Step {
                name: "@workflow/hook-next".to_string(),
                args: format!("[{}]", self.bindings[&hook].name),
                parallel: None,
                helper: false,
                resume,
            };
            let reply = self.reply();
            self.states[resume]
                .code
                .push(format!("if (!{reply}.ok) throw {reply}.error;"));
            let value = self.save_value(resume, format!("{reply}.value.value"), &[]);
            return Ok((resume, value));
        }
        let Expression::CallExpression(call) = &awaited.argument else {
            return self.native_await(
                awaited,
                current,
                handler,
                unsupported(
                    awaited.span,
                    "await requires a declared durable effect or helper",
                ),
            );
        };
        if !call.optional
            && call.arguments.is_empty()
            && let Expression::StaticMemberExpression(member) = &call.callee
            && !member.optional
            && member.property.name == "getConflict"
            && let Some(hook) = self.hook_binding(&member.object)
        {
            self.awaited_references.insert(member.object.span().start);
            let resume = self.state(handler);
            self.states[current].uses.insert(hook);
            self.states[current].next = Transfer::Step {
                name: "@workflow/hook-conflict".to_string(),
                args: format!("[{}]", self.bindings[&hook].name),
                parallel: None,
                helper: false,
                resume,
            };
            let reply = self.reply();
            self.states[resume]
                .code
                .push(format!("if (!{reply}.ok) throw {reply}.error;"));
            let value = self.save_value(resume, format!("{reply}.value"), &[]);
            return Ok((resume, value));
        }
        let helper = self.prepare_helper_target(call, current);
        let parallel = self.parallel_mode(call);
        let (name, args) = if let Some(mode) = parallel.as_deref() {
            let saved_refs = self.awaited_references.clone();
            match self.parallel_arguments(call, current) {
                Ok(args) => (format!("Promise.{mode}"), args),
                Err(diagnostic) => {
                    self.awaited_references = saved_refs;
                    // Fall back to a native-region await in Vercel mode unless
                    // the call is an array of unresolved calls with zero known
                    // steps/effects in the module (which preserves the strict
                    // unresolved-imported-step diagnostic).
                    let is_unresolved_array_only = self.steps.is_empty()
                        && self.effects.is_empty()
                        && matches!(call.arguments.as_slice(), [Argument::ArrayExpression(_)]);
                    if self.eager_parallel && !is_unresolved_array_only {
                        return self.native_await(awaited, current, handler, diagnostic);
                    }
                    return Err(diagnostic);
                }
            }
        } else {
            let name = if let Some(symbol) = helper {
                self.bindings[&symbol].name.clone()
            } else {
                match self.step_name(call) {
                    Ok(name) => name,
                    Err(diagnostic) => {
                        return self.dynamic_await_call(call, awaited, current, handler, diagnostic);
                    }
                }
            };
            let mut args = Vec::new();
            let mut inputs = Vec::new();
            for argument in &call.arguments {
                let (next, value, spread) = self.argument_value(argument, current, handler)?;
                current = next;
                inputs.push(value);
                args.push(format!("{spread}{}", self.bindings[&value].name));
            }
            self.states[current].uses.extend(inputs);
            self.states[current].uses.extend(helper);
            (name, format!("[{}]", args.join(", ")))
        };
        let resume = self.state(handler);
        self.states[current].next = Transfer::Step {
            name,
            args,
            parallel,
            helper: helper.is_some(),
            resume,
        };
        let reply = self.reply();
        self.states[resume]
            .code
            .push(format!("if (!{reply}.ok) throw {reply}.error;"));
        let value = self.save_value(resume, format!("{reply}.value"), &[]);
        Ok((resume, value))
    }

    fn parallel_arguments(
        &mut self,
        call: &CallExpression<'a>,
        state: StateId,
    ) -> Result<String, Diagnostic> {
        let [argument] = call.arguments.as_slice() else {
            return Err(unsupported(
                call.span,
                "parallel effects require one array or map result",
            ));
        };
        if let Argument::ArrayExpression(array) = argument {
            let mut requests = Vec::new();
            for element in &array.elements {
                let ArrayExpressionElement::CallExpression(effect) = element else {
                    return Err(unsupported(
                        element.span(),
                        "each parallel entry must directly call a durable effect",
                    ));
                };
                let (name, args) = self.step_call(effect, state)?;
                requests.push(self.parallel_request(&name, &args));
            }
            return Ok(format!("[{}]", requests.join(", ")));
        }
        let Argument::CallExpression(map) = argument else {
            return Err(unsupported(
                argument.span(),
                "expected an array or a map of durable effects",
            ));
        };
        let Expression::StaticMemberExpression(member) = &map.callee else {
            return Err(unsupported(map.span, "expected an array .map call"));
        };
        if member.property.name != "map" || member.optional || map.optional {
            return Err(unsupported(
                map.span,
                "expected a nonoptional array .map call",
            ));
        }
        let [Argument::ArrowFunctionExpression(callback)] = map.arguments.as_slice() else {
            return Err(unsupported(
                map.span,
                "expected one inline mapping callback",
            ));
        };
        let ArrowFunctionBody::CallExpression(effect) = &callback.body else {
            return Err(unsupported(
                callback.span,
                "mapping callback must directly return an effect",
            ));
        };
        if callback.r#async {
            return Err(unsupported(
                callback.span,
                "parallel mapper must be synchronous",
            ));
        }
        let (name, args) = self.step_call(effect, state)?;
        self.observe(state, map.span);
        let start = self.render(Span::new(map.span.start, effect.span.start));
        let end = self.render(Span::new(effect.span.end, map.span.end));
        let request = self.parallel_request(&name, &args);
        Ok(format!("[...{start}({request}){end}]"))
    }

    fn parallel_request(&self, name: &str, args: &str) -> String {
        if self.eager_parallel {
            format!("{}dispatch({}, [{args}])", self.prefix, quote(name))
        } else {
            format!("{{step:{},args:[{args}]}}", quote(name))
        }
    }

    fn collect_helper_targets(
        &self,
        expr: &Expression,
        targets: &mut BTreeSet<String>,
        refs: &mut Vec<(Span, Option<String>)>,
    ) -> Option<()> {
        match expr {
            Expression::Identifier(id) => {
                let reference = id.reference_id.get()?;
                let symbol = self
                    .semantic
                    .scoping()
                    .get_reference(reference)
                    .symbol_id()?;
                if let Some(name) = self.helpers.get(&symbol) {
                    targets.insert(name.clone());
                    refs.push((id.span, Some(name.clone())));
                } else {
                    targets.extend(self.helper_aliases.get(&symbol)?.iter().cloned());
                    refs.push((id.span, None));
                }
                Some(())
            }
            Expression::ConditionalExpression(expr) => {
                self.collect_helper_targets(&expr.consequent, targets, refs)?;
                self.collect_helper_targets(&expr.alternate, targets, refs)
            }
            Expression::ParenthesizedExpression(expr) => {
                self.collect_helper_targets(&expr.expression, targets, refs)
            }
            _ => None,
        }
    }

    fn use_helper_targets(&mut self, refs: Vec<(Span, Option<String>)>) {
        for (at, name) in refs {
            self.awaited_references.insert(at.start);
            if let Some(name) = name {
                self.edits.insert(at.start, (at.end, quote(&name)));
            }
        }
    }

    fn prepare_helper_target(&mut self, call: &CallExpression, state: StateId) -> Option<SymbolId> {
        if call.optional {
            return None;
        }
        let mut targets = BTreeSet::new();
        let mut refs = Vec::new();
        self.collect_helper_targets(&call.callee, &mut targets, &mut refs)?;
        self.called_helpers.extend(targets);
        self.use_helper_targets(refs);
        let span = call.callee.span();
        self.observe(state, span);
        let code = self.render(span);
        Some(self.save_value(state, code, &[]))
    }

    fn parallel_mode(&self, call: &CallExpression) -> Option<String> {
        if call.optional {
            return None;
        }
        let Expression::StaticMemberExpression(member) = &call.callee else {
            return None;
        };
        let Expression::Identifier(object) = &member.object else {
            return None;
        };
        let binding = object
            .reference_id
            .get()
            .and_then(|reference| self.semantic.scoping().get_reference(reference).symbol_id());
        if object.name != "Promise" || binding.is_some() || member.optional {
            return None;
        }
        let mode = member.property.name.as_str();
        matches!(mode, "all" | "race" | "allSettled" | "any").then(|| mode.to_string())
    }

    fn step_name(&mut self, call: &CallExpression) -> Result<String, Diagnostic> {
        if let Expression::StaticMemberExpression(member) = &call.callee
            && self.effect_name(call) == Some("@workflow/hook")
        {
            self.awaited_references.insert(member.object.span().start);
            return Ok("@workflow/hook".to_string());
        }
        let Expression::Identifier(callee) = &call.callee else {
            return Err(unsupported(
                call.span,
                "await requires a declared step call",
            ));
        };
        let name = callee
            .reference_id
            .get()
            .and_then(|reference| self.semantic.scoping().get_reference(reference).symbol_id())
            .and_then(|symbol| {
                self.steps
                    .get(&symbol)
                    .or_else(|| self.effects.get(&symbol))
            })
            .filter(|_| !call.optional)
            .ok_or_else(|| unsupported(callee.span, "await requires a declared step call"))?
            .clone();
        self.awaited_references.insert(callee.span.start);
        Ok(name)
    }

    fn step_call(
        &mut self,
        call: &CallExpression,
        current: StateId,
    ) -> Result<(String, String), Diagnostic> {
        Ok((self.step_name(call)?, self.call_arguments(call, current)?))
    }

    fn call_arguments(
        &mut self,
        call: &CallExpression,
        current: StateId,
    ) -> Result<String, Diagnostic> {
        let mut args = Vec::new();
        for arg in &call.arguments {
            let mut info = Syntax::default();
            info.visit_argument(arg);
            if info.suspension {
                return Err(unsupported(
                    arg.span(),
                    "await inside an argument requires expression lowering",
                ));
            }
            self.observe(current, arg.span());
            args.push(self.render(arg.span()));
        }
        Ok(args.join(", "))
    }

    fn reply(&self) -> String {
        format!("{}reply", self.prefix)
    }

    fn find_live(&mut self, parameters: &Locals) -> Result<(), Diagnostic> {
        loop {
            let mut changed = false;
            for index in (0..self.states.len()).rev() {
                let state = &self.states[index];
                let mut live = state.uses.clone();
                for to in state.next.successors().into_iter().flatten() {
                    live.extend(self.states[to].live.iter().copied());
                }
                if let Some((target, value)) = state.on_return.filter(|_| state.returns) {
                    live.extend(
                        self.states[target]
                            .live
                            .iter()
                            .filter(|symbol| **symbol != value)
                            .copied(),
                    );
                }
                live.retain(|symbol| !state.defs.contains(symbol));
                if let Some(handler) = state.handler {
                    live.extend(self.states[handler].live.iter().copied());
                }
                if state.live != live {
                    self.states[index].live = live;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        if let Some(symbol) = self.states[0].live.difference(parameters).next() {
            return Err(unsupported(
                self.bindings[symbol].span,
                "binding is needed before its declaration",
            ));
        }
        Ok(())
    }

    fn names(&self, locals: &Locals) -> String {
        locals
            .iter()
            .map(|symbol| self.bindings[symbol].name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn transition(&self, to: StateId) -> String {
        format!(
            "pc: {to}, locals: {{ {} }}",
            self.names(&self.states[to].live)
        )
    }

    fn emit(
        &self,
        parameters: &[(SymbolId, Option<String>)],
        bound_this: Option<&str>,
        this_binding: Option<SymbolId>,
        hoisted_vars: &[SymbolId],
    ) -> String {
        let locals = format!("{}locals", self.prefix);
        let reply = self.reply();
        let states = self.states.iter().enumerate().map(|(pc, state)| {
            let mut body = String::new();
            for symbol in &state.live {
                let binding = &self.bindings[symbol];
                let name = &binding.name;
                let keyword = if binding.mutable && !binding.boxed { "let" } else { "const" };
                body.push_str(&format!("{keyword} {name} = {locals}.{name};\n"));
            }
            let return_fn = format!("{}returnValue", self.prefix);
            let returning = format!("{}returning", self.prefix);
            let return_result = if let Some((to, value)) = state.on_return {
                let mut live = self.states[to].live.clone();
                live.remove(&value);
                let mut values = live.iter().map(|symbol| self.bindings[symbol].name.clone()).collect::<Vec<_>>();
                if self.states[to].live.contains(&value) {
                    values.push(format!("{}: {returning}", self.bindings[&value].name));
                }
                format!("{{kind:'continue', pc:{to}, get locals() {{ return {{{}}}; }} }}", values.join(", "))
            } else {
                format!("{{kind:'completed', value:{returning}}}")
            };
            if state.handler.is_some() {
                body.push_str("try {\n");
            }
            if state.returns {
                body.push_str(&format!("const {return_fn} = ({returning}) => ({return_result});\n"));
            }
            body.push_str(&state.code.join("\n"));
            body.push('\n');
            match &state.next {
                Transfer::Done => body.push_str("return {kind:'completed', value: void 0};"),
                Transfer::NativeRegion { code, after, scope_tail } => {
                    body.push_str(&format!(
                        "return {{kind:'native-region', {}, execute: async () => {{",
                        self.transition(pc)
                    ));
                    if state.handler.is_some() { body.push_str("try {"); }
                    if *scope_tail {
                        let normal = format!("{}normal", self.prefix);
                        body.push_str(&format!("const {normal} = {{}};const {returning} = await (async () => {{\n{code}\nreturn {normal};\n}})();"));
                        body.push_str(&format!("if ({returning} !== {normal}) return {return_fn}({returning});"));
                    } else {
                        body.push_str(code);
                    }
                    body.push_str(&format!("\nreturn {{kind:'continue', {}}};", self.transition(*after)));
                    if let Some(handler) = state.handler {
                        let error = format!("{}error", self.prefix);
                        body.push_str(&format!(
                            "}} catch ({error}) {{ return {{kind:'continue', {}, reply:{{error:{error}}}}}; }}",
                            self.transition(handler)
                        ));
                    }
                    body.push_str("}};");
                },
                Transfer::Replay => body.push_str("return {kind:'replay'};"),
                Transfer::OpenHook { options, resume } => body.push_str(&format!(
                    "return {{kind:'open-hook', options:{options}, {}}};", self.transition(*resume)
                )),
                Transfer::Jump(to) => body.push_str(&format!("return {{kind:'continue', {}}};", self.transition(*to))),
                Transfer::Branch { test, yes, no } => body.push_str(&format!(
                    "if ({test}) return {{kind:'continue', {}}};\nreturn {{kind:'continue', {}}};",
                    self.transition(*yes), self.transition(*no)
                )),
                Transfer::Step { name, args, parallel, helper, resume } => {
                    if self.eager_parallel && let Some(mode) = parallel {
                        let dispatch = format!("{}dispatch", self.prefix);
                        let names = self.names(&self.states[*resume].live);
                        body.push_str(&format!(
                            "return {{kind:'parallel-plan', step:{}, parallel:{}, pc:{resume}, get locals() {{ return {{{names}}}; }}, plan:({dispatch}) => ({args})}};",
                            quote(name), quote(mode)
                        ));
                    } else {
                    let strategy = parallel.as_ref().map_or_else(String::new, |mode| format!(", parallel: {}", quote(mode)));
                    let (kind, target) = if *helper { ("call", "helper") } else { ("suspended", "step") };
                    body.push_str(&format!(
                        "return {{kind:'{kind}', {target}: {}, args: {args}, {}{strategy}}};",
                        if *helper { name.clone() } else { quote(name) }, self.transition(*resume)
                    ));
                    }
                },
                Transfer::DynamicCall { callee, receiver, args, resume } => {
                    body.push_str(&format!(
                        "return {{kind:'dynamic-call', callee:{callee}, receiver:{receiver}, args:{args}, callPc:{pc}, callLocals:{locals}, {}}};",
                        self.transition(*resume)
                    ));
                }
                Transfer::Yield { value, resume } => {
                    body.push_str(&format!(
                        "return {{kind:'yield', value:{value}, {}}};",
                        self.transition(*resume)
                    ));
                }
            }
            if let Some(handler) = state.handler {
                let error = format!("{}error", self.prefix);
                body.push_str(&format!(
                    "\n}} catch ({error}) {{ return {{kind:'continue', {}, reply:{{error:{error}}}}}; }}",
                    self.transition(handler)
                ));
            }
            let region = if matches!(state.next, Transfer::NativeRegion { .. } | Transfer::DynamicCall { .. }) { "region: true, " } else { "" };
            if let Some(receiver) = bound_this {
                format!("{{ {region}run: (function({locals}, {reply}) {{\n{body}\n}}).bind({receiver}) }}")
            } else {
                format!("{{ {region}run: ({locals}, {reply}) => {{\n{body}\n}} }}")
            }
        }).collect::<Vec<_>>().join(",\n");
        let param_names = parameters
            .iter()
            .map(|(sym, default)| {
                let name = self.bindings[sym].name.as_str();
                match default {
                    Some(init) => format!("{name} = {init}"),
                    None => name.to_string(),
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        let mut param_entries = parameters
            .iter()
            .map(|(sym, _)| {
                let b = &self.bindings[sym];
                if b.boxed {
                    format!("{}: {{ v: {} }}", b.name, b.name)
                } else {
                    b.name.clone()
                }
            })
            .collect::<Vec<_>>();
        for sym in hoisted_vars {
            let b = &self.bindings[sym];
            if b.boxed {
                param_entries.push(format!("{}: {{ v: void 0 }}", b.name));
            } else {
                param_entries.push(format!("{}: void 0", b.name));
            }
        }
        if let Some(this_sym) = this_binding {
            param_entries.push(format!("{}: this", self.bindings[&this_sym].name));
            format!(
                "start: function({param_names}) {{ return {{{}}}; }}, states: [{states}]",
                param_entries.join(", ")
            )
        } else {
            format!(
                "start: ({param_names}) => ({{{}}}), states: [{states}]",
                param_entries.join(", ")
            )
        }
    }
}

pub fn compile(
    source: &str,
    path: &Path,
    name: &str,
    output: Output<'_>,
) -> Result<String, Diagnostic> {
    let source_type = SourceType::from_path(path)
        .map_err(|err| unsupported(Span::default(), err.to_string()))?
        .with_module(true);
    if source_type.is_typescript() || source_type.is_jsx() {
        let javascript = strip_types(source, path, source_type)?;
        return compile_javascript(
            &javascript,
            path,
            source_type.with_javascript(true).with_jsx(false),
            name,
            output,
        );
    }
    compile_javascript(source, path, source_type, name, output)
}

#[derive(Debug, Clone)]
pub struct ModuleCompileOutput {
    pub code: String,
    pub compiled: Vec<String>,
    pub skipped: Vec<(String, String)>,
}

/// Compile a library/helper module (including `node_modules` packages such as
/// `@ai-sdk/workflow`): registers top-level classes in the global continuation
/// class registry and lowers top-level `async` functions, `async function*`
/// generators, and `async` class methods into cross-module resumable programs.
/// Unsupported individual functions are reported in `skipped` while the rest
/// of the module remains resumable.
pub fn compile_module_detailed(
    source: &str,
    path: &Path,
    step_ids: &BTreeMap<String, String>,
) -> Result<ModuleCompileOutput, Diagnostic> {
    let source_type = SourceType::from_path(path)
        .map_err(|err| unsupported(Span::default(), err.to_string()))?
        .with_module(true);
    let owned;
    let (js_source, js_type) = if source_type.is_typescript() || source_type.is_jsx() {
        owned = strip_types(source, path, source_type)?;
        (owned.as_str(), source_type.with_javascript(true).with_jsx(false))
    } else {
        (source, source_type)
    };
    compile_library_javascript(js_source, path, js_type, step_ids)
}

pub fn compile_module(
    source: &str,
    path: &Path,
    step_ids: &BTreeMap<String, String>,
) -> Result<String, Diagnostic> {
    compile_module_detailed(source, path, step_ids).map(|out| out.code)
}

fn compile_library_javascript(
    source: &str,
    path: &Path,
    source_type: SourceType,
    ids: &BTreeMap<String, String>,
) -> Result<ModuleCompileOutput, Diagnostic> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, source_type.with_module(true)).parse();
    if let Some(error) = parsed.diagnostics.first() {
        return Err(unsupported(Span::default(), error.to_string()));
    }
    let analyzed = SemanticBuilder::new()
        .with_build_nodes(true)
        .with_check_syntax_error(true)
        .build(&parsed.program);
    if let Some(error) = analyzed.diagnostics.first() {
        return Err(unsupported(Span::default(), error.to_string()));
    }
    let semantic = &analyzed.semantic;
    let functions: Vec<_> = parsed.program.body.iter().filter_map(declaration).collect();
    let mut steps: BTreeMap<_, _> = functions
        .iter()
        .filter(|fun| directive(fun, "use step"))
        .filter_map(|fun| fun.id.as_ref())
        .map(|id| {
            (
                id.symbol_id.get().expect("resolved top-level step"),
                id.name.to_string(),
            )
        })
        .collect();
    let mut effects = BTreeMap::new();
    let mut imported_step_ids = BTreeMap::new();
    for statement in &parsed.program.body {
        let Statement::ImportDeclaration(import) = statement else {
            continue;
        };
        let Some(module) = import.source.value.as_str() else {
            continue;
        };
        for specifier in import.specifiers.iter().flatten() {
            let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier else {
                continue;
            };
            let exported = specifier.imported.name();
            let symbol = specifier.local.symbol_id.get().expect("resolved import");
            if module == "workflow" {
                let effect = match exported.as_str() {
                    "sleep" => "@workflow/sleep",
                    "experimental_rateLimit" => "@workflow/rate-limit",
                    "setAttributes" => "@workflow/set-attributes",
                    "createHook" => "@workflow/hook",
                    "createWebhook" => "@workflow/webhook",
                    _ => continue,
                };
                effects.insert(symbol, effect.to_string());
            } else if let Some(id) = ids.get(&format!("{module}#{exported}")) {
                let local = specifier.local.name.to_string();
                imported_step_ids.insert(local.clone(), id.as_str());
                steps.insert(symbol, local);
            }
        }
    }
    let filename = path.to_string_lossy();
    // Collect top-level classes — both `class Foo {}` and bundler-emitted
    // `var/const/let Foo = class {}`.
    let mut top_classes: Vec<(String, &Class<'_>)> = Vec::new();
    for stmt in &parsed.program.body {
        match stmt {
            Statement::ClassDeclaration(class) => {
                if let Some(id) = &class.id {
                    top_classes.push((id.name.to_string(), class.as_ref()));
                }
            }
            Statement::ExportDeclaration(export) => match &export.declaration {
                Declaration::ClassDeclaration(class) => {
                    if let Some(id) = &class.id {
                        top_classes.push((id.name.to_string(), class.as_ref()));
                    }
                }
                Declaration::VariableDeclaration(vars) => {
                    for decl in &vars.declarations {
                        if let BindingPattern::BindingIdentifier(id) = &decl.id
                            && let Some(Expression::ClassExpression(class)) = &decl.init
                        {
                            top_classes.push((id.name.to_string(), class.as_ref()));
                        }
                    }
                }
                _ => {}
            },
            Statement::VariableDeclaration(vars) => {
                for decl in &vars.declarations {
                    if let BindingPattern::BindingIdentifier(id) = &decl.id
                        && let Some(Expression::ClassExpression(class)) = &decl.init
                    {
                        top_classes.push((id.name.to_string(), class.as_ref()));
                    }
                }
            }
            _ => {}
        }
    }
    let classes: Vec<String> = top_classes
        .iter()
        .map(|(n, _)| n.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut closures_var = "$continuation_mod_closures".to_owned();
    while source.contains(&closures_var) {
        closures_var.push('_');
    }
    let mut closure_factories: Vec<(String, String)> = Vec::new();
    let empty_helpers = BTreeMap::new();

    let mut step_registry_entries = Vec::new();
    let mut sorted_steps: Vec<_> = steps.values().collect();
    sorted_steps.sort();
    for name in sorted_steps {
        if let Some(id) = imported_step_ids
            .get(name.as_str())
            .copied()
            .or_else(|| ids.get(name.as_str()).map(String::as_str))
        {
            step_registry_entries.push(format!("[{}]: {}", quote(name), quote(id)));
        }
    }
    let step_ids_obj = format!("{{ {} }}", step_registry_entries.join(", "));

    let mut attach_lines: Vec<String> = Vec::new();

    // Register top-level classes globally so instances from library modules
    // (e.g. WorkflowAgent, Zod classes) can be checkpointed across modules.
    for cls in &classes {
        let cls_id = format!("{filename}#{cls}");
        attach_lines.push(format!(
            "globalThis[Symbol.for('workflow.experimental.nodeContinuationClasses')]?.set({}, {cls});",
            quote(&cls_id)
        ));
    }

    // Register top-level functions globally as zero-env closures so callbacks
    // like `workflowDownload` or `runInTracingChannelSpan` serialize cleanly.
    let mut top_fn_names: BTreeSet<String> = BTreeSet::new();
    for fun in &functions {
        if directive(fun, "use step") || directive(fun, "use workflow") {
            continue;
        }
        if let Some(id) = &fun.id {
            top_fn_names.insert(id.name.to_string());
        }
    }
    for stmt in &parsed.program.body {
        let decls = match stmt {
            Statement::VariableDeclaration(vars) => Some(&vars.declarations),
            Statement::ExportDeclaration(export) => match &export.declaration {
                Declaration::VariableDeclaration(vars) => Some(&vars.declarations),
                _ => None,
            },
            _ => None,
        };
        if let Some(decls) = decls {
            for d in decls {
                if let BindingPattern::BindingIdentifier(id) = &d.id
                    && matches!(
                        d.init,
                        Some(
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        )
                    )
                {
                    top_fn_names.insert(id.name.to_string());
                }
            }
        }
    }
    for fn_name in &top_fn_names {
        let fn_id = format!("{filename}#fn:{fn_name}");
        attach_lines.push(format!(
            "if (typeof {fn_name} === 'function' && !Object.prototype.hasOwnProperty.call({fn_name}, Symbol.for('workflow.experimental.nodeContinuationClosure'))) {{ Object.defineProperty({fn_name}, Symbol.for('workflow.experimental.nodeContinuationClosure'), {{ value: {{ id: {}, env: [] }}, enumerable: false }}); globalThis[Symbol.for('workflow.experimental.nodeContinuationClosures')]?.set({}, () => {fn_name}); }}",
            quote(&fn_id),
            quote(&fn_id),
        ));
    }

    let mut gen_replacements: Vec<(u32, u32, String)> = Vec::new();
    let mut has_async_gen = false;
    let mut compiled_programs: Vec<String> = Vec::new();
    let mut skipped_programs: Vec<(String, String)> = Vec::new();

    // Lift closures inside synchronous top-level factory functions (e.g.
    // `createWorkflowAgentTelemetryRecorder`, `createTelemetryDispatcher`,
    // `createRestrictedTelemetryDispatcher`) so objects holding closures
    // returned by library helpers survive continuation checkpoints.
    {
        let scoping = semantic.scoping();
        for fun in &functions {
            if fun.r#async || fun.generator || directive(fun, "use step") || directive(fun, "use workflow") {
                continue;
            }
            let Some(fn_id_node) = &fun.id else { continue };
            let Some(fbody) = &fun.body else { continue };
            let fn_name = fn_id_node.name.as_str();
            let mut sync_cands: Vec<(Span, Vec<SymbolId>)> = Vec::new();
            for node in semantic.nodes().iter() {
                let c_span = match node.kind() {
                    AstKind::ArrowFunctionExpression(arrow) if inside(arrow.span, fbody.span) => {
                        let mut scan = ClosureScan::default();
                        scan.visit_arrow_function_expression(arrow);
                        if scan.has_this || scan.has_super_or_meta {
                            continue;
                        }
                        arrow.span
                    }
                    AstKind::Function(inner)
                        if inside(inner.span, fbody.span)
                            && inner.span != fun.span
                            && inner.is_expression()
                            && !inner.generator =>
                    {
                        let parent = semantic.nodes().parent_kind(node.id());
                        if matches!(parent, AstKind::MethodDefinition(_))
                            || matches!(parent, AstKind::ObjectProperty(prop) if prop.method)
                        {
                            continue;
                        }
                        let mut scan = ClosureScan::default();
                        if let Some(ib) = &inner.body {
                            for s in &ib.statements {
                                scan.visit_statement(s);
                            }
                        }
                        if scan.has_super_or_meta {
                            continue;
                        }
                        inner.span
                    }
                    _ => continue,
                };
                // Reject if closure uses unbound `arguments` or `eval` or captures
                // any mutated local variable declared inside `fun`.
                let mut ok = true;
                for ref_node in semantic.nodes().iter() {
                    if let AstKind::IdentifierReference(r) = ref_node.kind()
                        && inside(r.span, c_span)
                        && matches!(r.name.as_str(), "arguments" | "eval")
                        && r.reference_id
                            .get()
                            .and_then(|rid| scoping.get_reference(rid).symbol_id())
                            .is_none()
                    {
                        ok = false;
                        break;
                    }
                }
                if !ok {
                    continue;
                }
                let mut captures: Vec<SymbolId> = Vec::new();
                for sym in scoping.symbol_ids() {
                    let sym_span = scoping.symbol_span(sym);
                    if !inside(sym_span, fun.span) || inside(sym_span, c_span) {
                        continue;
                    }
                    let mut used_in_closure = false;
                    let mut mutated = false;
                    for ref_id in scoping.get_resolved_reference_ids(sym) {
                        let r = scoping.get_reference(*ref_id);
                        if r.is_write() {
                            mutated = true;
                        }
                        let at = semantic.reference_span(r);
                        if inside(at, c_span) {
                            used_in_closure = true;
                        }
                    }
                    if used_in_closure {
                        if mutated {
                            ok = false;
                            break;
                        }
                        captures.push(sym);
                    }
                }
                if ok {
                    sync_cands.push((c_span, captures));
                }
            }
            if sync_cands.is_empty() {
                continue;
            }
            // Lift bottom-up (shortest span first) so nested closures become
            // factory calls inside their enclosing closure.
            sync_cands.sort_by_key(|(s, _)| (s.end - s.start, s.start));
            struct SyncLifted {
                span: Span,
                id: String,
                captures: Vec<SymbolId>,
            }
            let mut sync_lifted: Vec<SyncLifted> = Vec::new();
            for (c_span, captures) in sync_cands {
                let cid = format!("{filename}#sync:{fn_name}#c{}", closure_factories.len());
                let cap_slots: BTreeMap<SymbolId, usize> = captures
                    .iter()
                    .enumerate()
                    .map(|(i, &s)| (s, i))
                    .collect();
                let mut local_edits: BTreeMap<u32, (u32, String)> = BTreeMap::new();
                for (&sym, &slot) in &cap_slots {
                    let expr = format!("$cenv[{slot}]");
                    for ref_id in scoping.get_resolved_reference_ids(sym) {
                        let r = scoping.get_reference(*ref_id);
                        let at = semantic.reference_span(r);
                        if !inside(at, c_span) {
                            continue;
                        }
                        let parent = semantic.nodes().parent_kind(r.node_id());
                        let shorthand = matches!(parent, AstKind::ObjectProperty(p) if p.shorthand)
                            || matches!(parent, AstKind::AssignmentTargetPropertyIdentifier(_));
                        let val = if shorthand {
                            format!("{}: {expr}", quote(scoping.symbol_name(sym)))
                        } else {
                            expr.clone()
                        };
                        local_edits.insert(at.start, (at.end, val));
                    }
                }
                for child in &sync_lifted {
                    if !inside(child.span, c_span) {
                        continue;
                    }
                    let shadowed = sync_lifted.iter().any(|other| {
                        other.span != child.span
                            && inside(other.span, c_span)
                            && inside(child.span, other.span)
                    });
                    if shadowed {
                        continue;
                    }
                    let child_env = child
                        .captures
                        .iter()
                        .map(|sym| {
                            if let Some(&slot) = cap_slots.get(sym) {
                                format!("$cenv[{slot}]")
                            } else {
                                scoping.symbol_name(*sym).to_string()
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(", ");
                    local_edits.insert(
                        child.span.start,
                        (
                            child.span.end,
                            format!("({closures_var}[{}]([{child_env}]))", quote(&child.id)),
                        ),
                    );
                }
                // Render `c_span` with `local_edits`.
                let mut rendered = String::new();
                let mut cursor = c_span.start;
                for (&at, (end, rep)) in local_edits.range(c_span.start..c_span.end) {
                    if at < cursor {
                        continue;
                    }
                    rendered.push_str(&source[cursor as usize..at as usize]);
                    rendered.push_str(rep);
                    cursor = *end;
                }
                rendered.push_str(&source[cursor as usize..c_span.end as usize]);
                let factory = format!(
                    "($cenv) => {{ const $cfn = ({rendered}); Object.defineProperty($cfn, Symbol.for('workflow.experimental.nodeContinuationClosure'), {{ value: {{ id: {}, env: $cenv }}, enumerable: false }}); return $cfn; }}",
                    quote(&cid)
                );
                let check_s = format!("({factory})");
                if Parser::new(&allocator, &check_s, source_type.with_module(true))
                    .parse()
                    .diagnostics
                    .is_empty()
                {
                    closure_factories.push((cid.clone(), factory));
                    sync_lifted.push(SyncLifted {
                        span: c_span,
                        id: cid,
                        captures,
                    });
                }
            }
            // Apply outermost lifted closures directly into `gen_replacements`.
            for item in &sync_lifted {
                let nested = sync_lifted
                    .iter()
                    .any(|outer| outer.span != item.span && inside(item.span, outer.span));
                if nested {
                    continue;
                }
                let env_args = item
                    .captures
                    .iter()
                    .map(|sym| scoping.symbol_name(*sym))
                    .collect::<Vec<_>>()
                    .join(", ");
                gen_replacements.push((
                    item.span.start,
                    item.span.end,
                    format!("({closures_var}[{}]([{env_args}]))", quote(&item.id)),
                ));
            }
        }
    }

    // Lower top-level async functions & async generators that are NOT `'use step'`
    // and NOT `'use workflow'` (those are handled by `compile()`).
    for fun in &functions {
        if !fun.r#async || directive(fun, "use step") || directive(fun, "use workflow") {
            continue;
        }
        let Some(id) = &fun.id else { continue };
        let fn_name = id.name.as_str();
        let Some(body) = &fun.body else { continue };
        let mut syn = Syntax::default();
        for stmt in &body.statements {
            syn.visit_statement(stmt);
        }
        if !syn.suspension {
            continue;
        }
        let prog_id = format!("{filename}#{fn_name}");
        let closure_prefix = format!("{prog_id}#");
        let saved_len = closure_factories.len();
        match lower_function(
            source,
            semantic,
            fun,
            fn_name,
            Some(ids),
            &steps,
            &effects,
            &empty_helpers,
            true,
            &closures_var,
            &closure_prefix,
            &mut closure_factories,
            None,
            fun.generator,
            false,
        ) {
            Ok((entry, _)) => {
                let check_src = format!("({{ {entry} }})");
                let closure_err = closure_factories[saved_len..].iter().find_map(|(_, f)| {
                    let s = format!("({f})");
                    Parser::new(&allocator, &s, source_type.with_module(true))
                        .parse()
                        .diagnostics
                        .first()
                        .map(|d| format!("invalid generated closure: {d}"))
                });
                let entry_err = Parser::new(&allocator, &check_src, source_type.with_module(true))
                    .parse()
                    .diagnostics
                    .first()
                    .map(|d| format!("invalid generated state machine: {d}"));
                if let Some(reason) = entry_err.or(closure_err) {
                    closure_factories.truncate(saved_len);
                    skipped_programs.push((fn_name.to_string(), reason));
                } else {
                    compiled_programs.push(fn_name.to_string());
                    if fun.generator {
                        has_async_gen = true;
                        let orig_name = format!("__orig_{fn_name}");
                        gen_replacements.push((id.span.start, id.span.end, orig_name.clone()));
                        attach_lines.push(format!(
                            "{{ const __p = {{ id: {}, stepIds: {step_ids_obj}, {entry} }}; globalThis[Symbol.for('workflow.experimental.nodeContinuationPrograms')]?.set({}, __p); }}",
                            quote(&prog_id),
                            quote(&prog_id),
                        ));
                        gen_replacements.push((
                            fun.span.end,
                            fun.span.end,
                            format!(
                                "\nfunction {fn_name}(...__a) {{ const __p = globalThis[Symbol.for('workflow.experimental.nodeContinuationPrograms')]?.get({}); if (!__p) return {orig_name}(...__a); return __makeResumableAsyncGen(__p, __p.start(...__a), () => {orig_name}(...__a)); }}",
                                quote(&prog_id),
                            ),
                        ));
                    } else {
                        attach_lines.push(format!(
                            "{{ const __p = {{ id: {}, stepIds: {step_ids_obj}, {entry} }}; globalThis[Symbol.for('workflow.experimental.nodeContinuationPrograms')]?.set({}, __p); {fn_name}[Symbol.for('workflow.experimental.nodeContinuation')] = __p; }}",
                            quote(&prog_id),
                            quote(&prog_id),
                        ));
                    }
                }
            }
            Err(err) => {
                closure_factories.truncate(saved_len);
                skipped_programs.push((fn_name.to_string(), err.to_string()));
            }
        }
    }

    // Lower async instance & static class methods (e.g. `WorkflowAgent.prototype.stream`).
    for (cls_name_owned, class) in &top_classes {
        let cls_name = cls_name_owned.as_str();
        for el in &class.body.body {
            let ClassElement::MethodDefinition(method) = el else {
                continue;
            };
            let PropertyKey::StaticIdentifier(key) = &method.key else {
                continue;
            };
            let fun = method.value.as_ref();
            if !fun.r#async || fun.generator || directive(fun, "use step") || directive(fun, "use workflow") {
                continue;
            }
            let Some(body) = &fun.body else { continue };
            let mut syn = Syntax::default();
            for s in &body.statements {
                syn.visit_statement(s);
            }
            if !syn.suspension {
                continue;
            }
            let mname = key.name.as_str();
            let qual_name = format!("{cls_name}.{mname}");
            let prog_id = format!("{filename}#{qual_name}");
            let closure_prefix = format!("{prog_id}#");
            let saved_len = closure_factories.len();
            match lower_function(
                source,
                semantic,
                fun,
                mname,
                Some(ids),
                &steps,
                &effects,
                &empty_helpers,
                true,
                &closures_var,
                &closure_prefix,
                &mut closure_factories,
                if method.r#static { Some(cls_name) } else { None },
                false,
                !method.r#static,
            ) {
                Ok((entry, _)) => {
                    let check_src = format!("({{ {entry} }})");
                    let closure_err = closure_factories[saved_len..].iter().find_map(|(_, f)| {
                        let s = format!("({f})");
                        Parser::new(&allocator, &s, source_type.with_module(true))
                            .parse()
                            .diagnostics
                            .first()
                            .map(|d| format!("invalid generated closure: {d}"))
                    });
                    let entry_err = Parser::new(&allocator, &check_src, source_type.with_module(true))
                        .parse()
                        .diagnostics
                        .first()
                        .map(|d| format!("invalid generated state machine: {d}"));
                    if let Some(reason) = entry_err.or(closure_err) {
                        closure_factories.truncate(saved_len);
                        skipped_programs.push((qual_name, reason));
                    } else {
                        compiled_programs.push(qual_name);
                        let target_expr = if method.r#static {
                            format!("{cls_name}.{mname}")
                        } else {
                            format!("{cls_name}.prototype.{mname}")
                        };
                        attach_lines.push(format!(
                            "{{ const __p = {{ id: {}, stepIds: {step_ids_obj}, {entry} }}; globalThis[Symbol.for('workflow.experimental.nodeContinuationPrograms')]?.set({}, __p); if (typeof {target_expr} === 'function') {target_expr}[Symbol.for('workflow.experimental.nodeContinuation')] = __p; }}",
                            quote(&prog_id),
                            quote(&prog_id),
                        ));
                    }
                }
                Err(err) => {
                    closure_factories.truncate(saved_len);
                    skipped_programs.push((qual_name, err.to_string()));
                }
            }
        }
    }

    if attach_lines.is_empty() {
        return Ok(ModuleCompileOutput {
            code: source.to_string(),
            compiled: compiled_programs,
            skipped: skipped_programs,
        });
    }
    let mut patched_source = source.to_string();
    if !gen_replacements.is_empty() {
        // Apply replacements from end to start so byte offsets stay valid.
        gen_replacements.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
        for (start, end, rep) in gen_replacements {
            patched_source.replace_range(start as usize..end as usize, &rep);
        }
    }
    let async_gen_helper = if has_async_gen {
        r#"function __makeResumableAsyncGen(__p, __locals, __fallback) {
  const __s = { id: __p.id, pc: 0, locals: __locals, done: false };
  let __native;
  const __g = {};
  Object.defineProperty(__g, Symbol.for('workflow.experimental.nodeContinuationAsyncGen'), { value: __s, enumerable: false });
  __g.next = async function(v) { __native ??= __fallback(); return __native.next(v); };
  __g.return = async function(v) { __s.done = true; return __native ? __native.return(v) : { value: v, done: true }; };
  __g.throw = async function(e) { __s.done = true; if (__native) return __native.throw(e); throw e; };
  __g[Symbol.asyncIterator] = function() { return this; };
  return __g;
}
"#
    } else {
        ""
    };
    let closures_decl = if closure_factories.is_empty() {
        String::new()
    } else {
        let entries = closure_factories
            .iter()
            .map(|(id, factory)| format!("[{}]: {factory}", quote(id)))
            .collect::<Vec<_>>()
            .join(",\n");
        let reg = closure_factories
            .iter()
            .map(|(id, _)| {
                format!(
                    "globalThis[Symbol.for('workflow.experimental.nodeContinuationClosures')]?.set({}, {closures_var}[{}]);",
                    quote(id),
                    quote(id)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("\nconst {closures_var} = {{\n{entries}\n}};\n{reg}\n")
    };
    // Insert `closures_decl` right after the last `import` declaration so any
    // module-level sync factory calls during initialization see it without TDZ.
    let import_end = parsed
        .program
        .body
        .iter()
        .filter_map(|s| match s {
            Statement::ImportDeclaration(imp) => Some(imp.span.end as usize),
            _ => None,
        })
        .max()
        .unwrap_or(0);
    let emitted = if !closures_decl.is_empty() && import_end <= patched_source.len() {
        // Compute adjusted offset in `patched_source` (replacements only occur
        // inside function bodies, which come after imports).
        format!(
            "{}\n{async_gen_helper}{closures_decl}{}\n;(() => {{\n{}\n}})();\n",
            &patched_source[..import_end],
            &patched_source[import_end..],
            attach_lines.join("\n")
        )
    } else {
        format!(
            "{async_gen_helper}{patched_source}\n{closures_decl};(() => {{\n{}\n}})();\n",
            attach_lines.join("\n")
        )
    };
    let check = Parser::new(&allocator, &emitted, source_type.with_module(true)).parse();
    if let Some(error) = check.diagnostics.first() {
        return Err(unsupported(
            Span::default(),
            format!("invalid generated library continuation: {error}"),
        ));
    }
    Ok(ModuleCompileOutput {
        code: emitted,
        compiled: compiled_programs,
        skipped: skipped_programs,
    })
}

fn strip_types(source: &str, path: &Path, source_type: SourceType) -> Result<String, Diagnostic> {
    use oxc_codegen::Codegen;
    use oxc_transformer::{TransformOptions, Transformer};
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if let Some(error) = parsed.diagnostics.first() {
        return Err(unsupported(Span::default(), error.to_string()));
    }
    let mut program = parsed.program;
    let analyzed = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .build(&program);
    if let Some(error) = analyzed.diagnostics.first() {
        return Err(unsupported(Span::default(), error.to_string()));
    }
    let lowered = Transformer::new(&allocator, path, &TransformOptions::default())
        .build_with_scoping(analyzed.semantic.into_scoping(), &mut program);
    if let Some(error) = lowered.diagnostics.first() {
        return Err(unsupported(Span::default(), error.to_string()));
    }
    Ok(Codegen::new().build(&program).code)
}

fn compile_javascript(
    source: &str,
    path: &Path,
    source_type: SourceType,
    name: &str,
    output: Output<'_>,
) -> Result<String, Diagnostic> {
    use sha2::{Digest, Sha256};
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, source_type.with_module(true)).parse();
    if let Some(error) = parsed.diagnostics.first() {
        return Err(unsupported(Span::default(), error.to_string()));
    }
    let analyzed = SemanticBuilder::new()
        .with_build_nodes(true)
        .with_check_syntax_error(true)
        .build(&parsed.program);
    if let Some(error) = analyzed.diagnostics.first() {
        return Err(unsupported(Span::default(), error.to_string()));
    }
    let semantic = &analyzed.semantic;
    let functions: Vec<_> = parsed.program.body.iter().filter_map(declaration).collect();
    let (workflow, bound_this): (&Function<'_>, Option<&str>) =
        if let Some((cls_name, method_name)) = name.split_once('.') {
            let found = parsed.program.body.iter().find_map(|stmt| {
                let class = match stmt {
                    Statement::ClassDeclaration(class) => Some(class.as_ref()),
                    Statement::ExportDeclaration(export) => match &export.declaration {
                        Declaration::ClassDeclaration(class) => Some(class.as_ref()),
                        _ => None,
                    },
                    _ => None,
                }?;
                if !class.id.as_ref().is_some_and(|id| id.name == cls_name) {
                    return None;
                }
                class.body.body.iter().find_map(|el| {
                    let ClassElement::MethodDefinition(method) = el else {
                        return None;
                    };
                    if !method.r#static {
                        return None;
                    }
                    let PropertyKey::StaticIdentifier(key) = &method.key else {
                        return None;
                    };
                    if key.name == method_name && directive(&method.value, "use workflow") {
                        Some(method.value.as_ref())
                    } else {
                        None
                    }
                })
            });
            let fun = found
                .ok_or_else(|| unsupported(Span::default(), format!("unknown workflow {name}")))?;
            (fun, Some(cls_name))
        } else {
            let fun = functions
                .iter()
                .copied()
                .find(|fun| {
                    fun.id.as_ref().is_some_and(|id| id.name == name)
                        && directive(fun, "use workflow")
                })
                .ok_or_else(|| unsupported(Span::default(), format!("unknown workflow {name}")))?;
            (fun, None)
        };
    let mut steps: BTreeMap<_, _> = functions
        .iter()
        .filter(|fun| directive(fun, "use step"))
        .filter_map(|fun| fun.id.as_ref())
        .map(|id| {
            (
                id.symbol_id.get().expect("resolved top-level step"),
                id.name.to_string(),
            )
        })
        .collect();
    let mut effects = BTreeMap::new();
    let mut imported_step_ids = BTreeMap::new();
    let mut define_hooks = BTreeSet::new();
    if let Output::Vercel(ids) = &output {
        for statement in &parsed.program.body {
            let Statement::ImportDeclaration(import) = statement else {
                continue;
            };
            let Some(module) = import.source.value.as_str() else {
                continue;
            };
            for specifier in import.specifiers.iter().flatten() {
                let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier else {
                    continue;
                };
                let exported = specifier.imported.name();
                let symbol = specifier.local.symbol_id.get().expect("resolved import");
                if module == "workflow" {
                    let effect = match exported.as_str() {
                        "sleep" => "@workflow/sleep",
                        "experimental_rateLimit" => "@workflow/rate-limit",
                        "setAttributes" => "@workflow/set-attributes",
                        "createHook" => "@workflow/hook",
                        "createWebhook" => "@workflow/webhook",
                        "defineHook" => {
                            define_hooks.insert(symbol);
                            continue;
                        }

                        _ => continue,
                    };
                    effects.insert(symbol, effect.to_string());
                } else if let Some(id) = ids.get(&format!("{module}#{exported}")) {
                    let local = specifier.local.name.to_string();
                    imported_step_ids.insert(local.clone(), id.as_str());
                    steps.insert(symbol, local);
                }
            }
        }
    }
    // The SDK's workflow-context wrapper delegates create(options) to
    // createHook(options). Only recognize immutable bindings from that SDK
    // factory and reject other uses of the wrapper inside a lowered body.
    for node in semantic.nodes().iter() {
        let AstKind::VariableDeclaration(declarations) = node.kind() else {
            continue;
        };
        if declarations.kind != VariableDeclarationKind::Const {
            continue;
        }
        for declaration in &declarations.declarations {
            let BindingPattern::BindingIdentifier(binding) = &declaration.id else {
                continue;
            };
            let Some(Expression::CallExpression(call)) = &declaration.init else {
                continue;
            };
            let Expression::Identifier(factory) = &call.callee else {
                continue;
            };
            let symbol = binding.symbol_id.get().expect("resolved typed hook");
            if !call.optional
                && factory
                    .reference_id
                    .get()
                    .and_then(|reference| semantic.scoping().get_reference(reference).symbol_id())
                    .is_some_and(|symbol| define_hooks.contains(&symbol))
                && semantic.scoping().get_resolved_reference_ids(symbol).iter().all(|reference| {
                    let id = semantic.scoping().get_reference(*reference).node_id();
                    let member_id = semantic.nodes().parent_id(id);
                    matches!(
                        (semantic.nodes().kind(member_id), semantic.nodes().parent_kind(member_id)),
                        (AstKind::StaticMemberExpression(member), AstKind::CallExpression(call))
                            if !member.optional && !call.optional && member.property.name == "create"
                                && call.callee.span() == member.span
                    )
                })
            {
                effects.insert(symbol, "@workflow/typed-hook".to_string());
            }
        }
    }
    let helpers: BTreeMap<_, _> = functions
        .iter()
        .filter(|fun| fun.r#async && !fun.generator && !directive(fun, "use step"))
        .filter_map(|fun| fun.id.as_ref())
        .map(|id| {
            (
                id.symbol_id.get().expect("resolved helper"),
                id.name.to_string(),
            )
        })
        .collect();
    let classes: Vec<String> = parsed
        .program
        .body
        .iter()
        .filter_map(class_name)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut closures_var = "$continuation_closures".to_owned();
    while source.contains(&closures_var) {
        closures_var.push('_');
    }
    let mut closure_factories: Vec<(String, String)> = Vec::new();
    let vercel_step_ids = match &output {
        Output::Vercel(ids) => Some(*ids),
        Output::Node => None,
    };
    let filename_str = path.to_string_lossy();
    let closure_id_prefix = format!("{filename_str}#{name}#");
    let (entry, mut pending) = lower_function(
        source,
        semantic,
        workflow,
        name,
        vercel_step_ids,
        &steps,
        &effects,
        &helpers,
        matches!(output, Output::Vercel(_)),
        &closures_var,
        &closure_id_prefix,
        &mut closure_factories,
        bound_this,
        false,
        false,
    )?;
    let mut companions = BTreeMap::new();
    while let Some(helper_name) = pending.pop_first() {
        if companions.contains_key(&helper_name) {
            continue;
        }
        let function = functions
            .iter()
            .copied()
            .find(|fun| fun.id.as_ref().is_some_and(|id| id.name == helper_name.as_str()))
            .ok_or_else(|| unsupported(workflow.span, format!("missing helper {helper_name}")))?;
        let (code, called) = lower_function(
            source,
            semantic,
            function,
            &helper_name,
            vercel_step_ids,
            &steps,
            &effects,
            &helpers,
            matches!(output, Output::Vercel(_)),
            &closures_var,
            &closure_id_prefix,
            &mut closure_factories,
            None,
            false,
            false,
        )?;
        companions.insert(helper_name, code);
        pending.extend(called);
    }
    let companions = companions
        .iter()
        .map(|(name, body)| format!("[{}]: {{ {body} }}", quote(name)))
        .collect::<Vec<_>>()
        .join(", ");
    let classes_prop = if classes.is_empty() {
        String::new()
    } else {
        let entries = classes
            .iter()
            .map(|name| format!("[{}]: {name}", quote(name)))
            .collect::<Vec<_>>()
            .join(", ");
        format!(", classes: {{ {entries} }}")
    };
    let closures_prop = if closure_factories.is_empty() {
        String::new()
    } else {
        format!(", closures: {closures_var}")
    };
    let program = format!("{entry}, helpers: {{ {companions} }}{closures_prop}{classes_prop}");
    let wrap_program = |body: String| {
        if closure_factories.is_empty() && !matches!(output, Output::Vercel(_)) {
            body
        } else {
            let entries = closure_factories
                .iter()
                .map(|(id, factory)| format!("[{}]: {factory}", quote(id)))
                .collect::<Vec<_>>()
                .join(",\n");
            let mut reg_global = String::new();
            if matches!(output, Output::Vercel(_)) {
                for (id, _) in &closure_factories {
                    reg_global.push_str(&format!(
                        "globalThis[Symbol.for('workflow.experimental.nodeContinuationClosures')]?.set({}, {closures_var}[{}]);\n",
                        quote(id),
                        quote(id)
                    ));
                }
                for cls in &classes {
                    let cls_id = format!("{filename_str}#{cls}");
                    reg_global.push_str(&format!(
                        "globalThis[Symbol.for('workflow.experimental.nodeContinuationClasses')]?.set({}, {cls});\n",
                        quote(&cls_id)
                    ));
                }
            }
            if closure_factories.is_empty() && reg_global.is_empty() {
                body
            } else {
                let closures_decl = if closure_factories.is_empty() {
                    String::new()
                } else {
                    format!("const {closures_var} = {{\n{entries}\n}};\n")
                };
                format!("(() => {{ {closures_decl}{reg_global}return {body}; }})()")
            }
        }
    };
    let mut steps: Vec<_> = steps.values().collect();
    steps.sort();
    let emitted = match output {
        Output::Node => {
            // Keep the original declarations so untransformed helpers and
            // step bodies have the exact original module environment.
            let registry = steps
                .iter()
                .map(|name| format!("[{}]: {name}", quote(name)))
                .collect::<Vec<_>>()
                .join(", ");
            let obj = wrap_program(format!("{{ {program}, steps: {{ {registry} }} }}"));
            let code = format!("{source}\n;export default {obj};\n");
            let version = format!("{:x}", Sha256::digest(code.as_bytes()));
            format!(
                "{code}export const workflowVersion = {};\n",
                quote(&version)
            )
        }
        Output::Vercel(ids) => {
            let registry = steps
                .iter()
                .map(|name| {
                    let id = imported_step_ids
                        .get(*name)
                        .copied()
                        .or_else(|| ids.get(*name).map(String::as_str))
                        .ok_or_else(|| {
                            unsupported(workflow.span, format!("missing Vercel step ID for {name}"))
                        })?;
                    Ok(format!("[{}]: {}", quote(name), quote(id)))
                })
                .collect::<Result<Vec<_>, Diagnostic>>()?
                .join(", ");
            let obj = wrap_program(format!("{{ {program}, stepIds: {{ {registry} }} }}"));
            format!(
                "{source}\n;{name}[Symbol.for('workflow.experimental.nodeContinuation')] = {obj};\n"
            )
        }
    };
    let check = Parser::new(&allocator, &emitted, source_type.with_module(true)).parse();
    if let Some(error) = check.diagnostics.first() {
        return Err(unsupported(
            workflow.span,
            format!("unsupported control flow in generated workflow: {error}"),
        ));
    }
    let verified = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .build(&check.program);
    if let Some(error) = verified.diagnostics.first() {
        return Err(unsupported(
            workflow.span,
            format!("unsupported control flow in generated workflow: {error}"),
        ));
    }
    Ok(emitted)
}

#[derive(Default)]
struct ClosureScan {
    has_this: bool,
    has_super_or_meta: bool,
}

impl<'a> Visit<'a> for ClosureScan {
    fn visit_function(&mut self, _: &Function<'a>, _: oxc_syntax::scope::ScopeFlags) {}
    fn visit_this_expression(&mut self, _: &ThisExpression) {
        self.has_this = true;
    }
    fn visit_super(&mut self, _: &Super) {
        self.has_super_or_meta = true;
    }
    fn visit_new_target(&mut self, _: &NewTarget) {
        self.has_super_or_meta = true;
    }
}

fn lower_function<'a>(
    source: &'a str,
    semantic: &'a Semantic<'a>,
    workflow: &'a Function<'a>,
    workflow_name: &str,
    vercel_step_ids: Option<&BTreeMap<String, String>>,
    steps: &BTreeMap<SymbolId, String>,
    effects: &BTreeMap<SymbolId, String>,
    helpers: &BTreeMap<SymbolId, String>,
    eager_parallel: bool,
    closures_var: &str,
    closure_id_prefix: &str,
    closure_factories: &mut Vec<(String, String)>,
    bound_this: Option<&str>,
    allow_generator: bool,
    allow_this: bool,
) -> Result<(String, BTreeSet<String>), Diagnostic> {
    if !workflow.r#async
        || (workflow.generator && !allow_generator)
        || workflow.params.rest.is_some()
    {
        return Err(unsupported(
            workflow.span,
            "workflow must be an async function with simple parameters",
        ));
    }
    let body = workflow
        .body
        .as_ref()
        .expect("workflow directive has a body");
    let scoping = semantic.scoping();
    let mut prefix = "$continuation_".to_owned();
    while source.contains(&prefix)
        || scoping
            .symbol_ids()
            .any(|id| scoping.symbol_name(id).starts_with(&prefix))
    {
        prefix.push('_');
    }
    let mut compiler = Compiler {
        source,
        semantic,
        bindings: BTreeMap::new(),
        edits: BTreeMap::new(),
        prefixes: BTreeMap::new(),
        suffixes: BTreeMap::new(),
        steps: steps.clone(),
        effects: effects.clone(),
        helpers: helpers.clone(),
        called_helpers: BTreeSet::new(),
        helper_aliases: BTreeMap::new(),
        hook_bindings: BTreeSet::new(),
        eager_parallel,
        states: Vec::new(),
        prefix,
        closures_var: closures_var.to_owned(),
        on_return: None,
        next_synthetic: scoping.symbol_ids().len(),
        awaited_references: BTreeSet::new(),
        replay_spans: Vec::new(),
        closure_spans: Vec::new(),
        loop_targets: None,
    };
    struct NestedStep {
        span: Span,
        step_id: String,
        is_fn_decl: Option<SymbolId>,
    }
    let mut nested_steps: Vec<NestedStep> = Vec::new();
    let mut nested_step_spans: Vec<Span> = Vec::new();
    let mut shorthand_bindings = BTreeSet::new();
    let mut parallel_mapper_spans = BTreeSet::new();
    for node in semantic.nodes().iter() {
        match node.kind() {
            AstKind::BindingProperty(property) if property.shorthand => {
                shorthand_bindings.insert(property.key.span().start);
            }
            AstKind::CallExpression(call)
                if inside(call.span, body.span) && compiler.parallel_mode(call).is_some() =>
            {
                if let [Argument::CallExpression(map)] = call.arguments.as_slice()
                    && let Expression::StaticMemberExpression(member) = &map.callee
                    && member.property.name == "map"
                    && !member.optional
                    && !map.optional
                    && let [Argument::ArrowFunctionExpression(cb)] = map.arguments.as_slice()
                    && !cb.r#async
                    && matches!(cb.body, ArrowFunctionBody::CallExpression(_))
                {
                    parallel_mapper_spans.insert(cb.span.start);
                }
            }
            AstKind::ArrowFunctionExpression(arrow)
                if inside(arrow.span, body.span)
                    && matches!(
                        &arrow.body,
                        ArrowFunctionBody::FunctionBody(fbody)
                            if fbody.directives.iter().any(|d| d.expression.value == "use step")
                    ) =>
            {
                let step_name = match semantic.nodes().parent_kind(node.id()) {
                    AstKind::VariableDeclarator(decl) => match &decl.id {
                        BindingPattern::BindingIdentifier(id) => Some(id.name.as_str()),
                        _ => None,
                    },
                    _ => None,
                };
                let step_id = step_name.and_then(|s| {
                    vercel_step_ids
                        .and_then(|ids| ids.get(&format!("{workflow_name}/{s}")))
                        .cloned()
                });
                let Some(step_id) = step_id else {
                    return Err(unsupported(
                        arrow.span,
                        "nested 'use step' functions are unsupported",
                    ));
                };
                nested_step_spans.push(arrow.span);
                nested_steps.push(NestedStep {
                    span: arrow.span,
                    step_id,
                    is_fn_decl: None,
                });
            }
            AstKind::Function(func)
                if inside(func.span, body.span)
                    && func.span != workflow.span
                    && directive(func, "use step") =>
            {
                let (step_name, fn_decl_sym) = if let Some(id) = &func.id {
                    (
                        Some(id.name.as_str()),
                        if func.is_declaration() {
                            id.symbol_id.get()
                        } else {
                            None
                        },
                    )
                } else {
                    match semantic.nodes().parent_kind(node.id()) {
                        AstKind::VariableDeclarator(decl) => match &decl.id {
                            BindingPattern::BindingIdentifier(id) => (Some(id.name.as_str()), None),
                            _ => (None, None),
                        },
                        _ => (None, None),
                    }
                };
                let step_id = step_name.and_then(|s| {
                    vercel_step_ids
                        .and_then(|ids| ids.get(&format!("{workflow_name}/{s}")))
                        .cloned()
                });
                let Some(step_id) = step_id else {
                    return Err(unsupported(
                        func.span,
                        "nested 'use step' functions are unsupported",
                    ));
                };
                nested_step_spans.push(func.span);
                nested_steps.push(NestedStep {
                    span: func.span,
                    step_id,
                    is_fn_decl: fn_decl_sym,
                });
            }
            AstKind::IdentifierReference(reference)
                if inside(reference.span, body.span)
                    && matches!(reference.name.as_str(), "arguments" | "eval") =>
            {
                let bound = reference
                    .reference_id
                    .get()
                    .and_then(|id| scoping.get_reference(id).symbol_id())
                    .is_some();
                if !bound {
                    return Err(unsupported(
                        reference.span,
                        "dynamic scope and implicit arguments are unsupported",
                    ));
                }
            }
            _ => {}
        }
    }
    for (index, symbol) in scoping.symbol_ids().enumerate() {
        let span = scoping.symbol_span(symbol);
        if !inside(span, workflow.params.span) && !inside(span, body.span) {
            continue;
        }
        let name = format!("{}binding{index}", compiler.prefix);
        let mut refs = Vec::new();
        let mut mutable = false;
        for id in scoping.get_resolved_reference_ids(symbol) {
            let reference = scoping.get_reference(*id);
            let at = semantic.reference_span(reference);
            refs.push(at);
            mutable |= reference.is_write();
            let parent = semantic.nodes().parent_kind(reference.node_id());
            let shorthand = matches!(parent, AstKind::ObjectProperty(property) if property.shorthand)
                || matches!(parent, AstKind::AssignmentTargetPropertyIdentifier(_));
            let value = if shorthand {
                format!("{}: {name}", quote(scoping.symbol_name(symbol)))
            } else {
                name.clone()
            };
            compiler.edits.insert(at.start, (at.end, value));
        }
        if mutable && scoping.symbol_flags(symbol).is_const_variable() {
            return Err(unsupported(
                span,
                "assignment to const is unsupported in transformed code",
            ));
        }
        let shorthand = shorthand_bindings.contains(&span.start);
        let value = if shorthand {
            format!("{}: {name}", quote(scoping.symbol_name(symbol)))
        } else {
            name.clone()
        };
        compiler.edits.insert(span.start, (span.end, value));
        compiler.bindings.insert(
            symbol,
            Binding {
                span,
                name,
                refs,
                mutable,
                boxed: false,
            },
        );
    }

    for node in semantic.nodes().iter() {
        let AstKind::VariableDeclarator(decl) = node.kind() else {
            continue;
        };
        if !inside(decl.span, body.span) {
            continue;
        }
        let BindingPattern::BindingIdentifier(id) = &decl.id else {
            continue;
        };
        let Some(symbol) = id.symbol_id.get() else {
            continue;
        };
        if !scoping.symbol_flags(symbol).is_const_variable() {
            continue;
        }
        let Some(init) = &decl.init else {
            continue;
        };
        let mut syntax = Syntax::default();
        syntax.visit_expression(init);
        if syntax.suspension {
            continue;
        }
        let mut targets = BTreeSet::new();
        let mut references = Vec::new();
        if compiler
            .collect_helper_targets(init, &mut targets, &mut references)
            .is_some()
        {
            compiler.helper_aliases.insert(symbol, targets);
            compiler.use_helper_targets(references);
        }
    }
    let mut parameter_symbols = Locals::new();
    let mut parameters: Vec<(SymbolId, Option<String>)> = Vec::new();
    let mut destructured_params: Vec<(Span, SymbolId)> = Vec::new();
    for parameter in &workflow.params.items {
        let default_expr = if let Some(init) = &parameter.initializer {
            if !eager_parallel {
                return Err(unsupported(
                    parameter.span,
                    "workflow parameter defaults are unsupported",
                ));
            }
            let mut info = Syntax::default();
            info.visit_expression(init);
            if info.suspension {
                return Err(unsupported(
                    parameter.span,
                    "workflow parameter defaults with await are unsupported",
                ));
            }
            Some(compiler.render(init.span()))
        } else {
            None
        };
        if let BindingPattern::BindingIdentifier(id) = &parameter.pattern {
            let symbol = id.symbol_id.get().expect("resolved workflow parameter");
            parameter_symbols.insert(symbol);
            parameters.push((symbol, default_expr));
        } else if eager_parallel {
            let synth = compiler.synthetic();
            parameter_symbols.insert(synth);
            parameters.push((synth, default_expr));
            destructured_params.push((parameter.pattern.span(), synth));
        } else {
            return Err(unsupported(
                parameter.span,
                "workflow parameters must be simple identifiers",
            ));
        }
    }

    // For instance methods (`allow_this == true`), capture `this` as a synthetic
    // local parameter and rewrite top-level `this` references inside `body.span`
    // (outside nested regular `function` expressions) to that local.
    let this_binding = if allow_this {
        let mut this_spans = Vec::new();
        for node in semantic.nodes().iter() {
            if let AstKind::ThisExpression(te) = node.kind()
                && inside(te.span, body.span)
            {
                // Only rewrite `this` belonging to this method (not inside a
                // nested non-arrow `function` expression).
                let mut cur = semantic.nodes().parent_id(node.id());
                let mut in_inner_fn = false;
                loop {
                    let kind = semantic.nodes().kind(cur);
                    if let AstKind::Function(f) = kind {
                        if f.span != workflow.span {
                            in_inner_fn = true;
                        }
                        break;
                    }
                    let next = semantic.nodes().parent_id(cur);
                    if next == cur {
                        break;
                    }
                    cur = next;
                }
                if !in_inner_fn {
                    this_spans.push(te.span);
                }
            }
        }
        if this_spans.is_empty() {
            None
        } else {
            let sym = compiler.synthetic();
            let this_name = compiler.bindings[&sym].name.clone();
            for sp in &this_spans {
                compiler.edits.insert(sp.start, (sp.end, this_name.clone()));
            }
            if let Some(b) = compiler.bindings.get_mut(&sym) {
                b.refs = this_spans;
            }
            parameter_symbols.insert(sym);
            Some(sym)
        }
    } else {
        None
    };

    // ---- Closure conversion (lambda lifting + mutable capture boxing) ----
    // Identify bindings that can safely be boxed into `{ v: ... }` if mutated
    // and captured by a lifted inner closure.
    #[derive(Clone, Copy)]
    enum BoxKind {
        Param,
        Catch,
        VarDecl {
            id_span: Span,
            init_span: Option<Span>,
            suspending_init: bool,
        },
    }
    let mut boxable: BTreeMap<SymbolId, BoxKind> = BTreeMap::new();
    for &sym in &parameter_symbols {
        boxable.insert(sym, BoxKind::Param);
    }
    let mut potential_hook_symbols = BTreeSet::new();
    for node in semantic.nodes().iter() {
        match node.kind() {
            AstKind::VariableDeclarator(decl) if inside(decl.span, body.span) => {
                let BindingPattern::BindingIdentifier(id) = &decl.id else {
                    continue;
                };
                let Some(sym) = id.symbol_id.get() else {
                    continue;
                };
                if let Some(Expression::CallExpression(call)) = &decl.init
                    && compiler.effect_name(call).is_some_and(|e| {
                        matches!(e, "@workflow/hook" | "@workflow/webhook" | "@workflow/typed-hook")
                    })
                {
                    potential_hook_symbols.insert(sym);
                }
                let parent_id = semantic.nodes().parent_id(node.id());
                let AstKind::VariableDeclaration(var_decl) = semantic.nodes().kind(parent_id) else {
                    continue;
                };
                if !matches!(
                    var_decl.kind,
                    VariableDeclarationKind::Let | VariableDeclarationKind::Var
                ) {
                    continue;
                }
                let grand_parent = semantic.nodes().parent_kind(parent_id);
                if matches!(
                    grand_parent,
                    AstKind::ForStatement(_)
                        | AstKind::ForInStatement(_)
                        | AstKind::ForOfStatement(_)
                ) {
                    continue;
                }
                let suspending_init = decl.init.as_ref().is_some_and(|init| {
                    let mut info = Syntax::default();
                    info.visit_expression(init);
                    info.suspension
                });
                boxable.insert(
                    sym,
                    BoxKind::VarDecl {
                        id_span: id.span,
                        init_span: decl.init.as_ref().map(GetSpan::span),
                        suspending_init,
                    },
                );
            }
            AstKind::CatchParameter(param) if inside(param.span, body.span) => {
                if let BindingPattern::BindingIdentifier(id) = &param.pattern
                    && let Some(sym) = id.symbol_id.get()
                {
                    boxable.insert(sym, BoxKind::Catch);
                }
            }
            _ => {}
        }
    }

    // Collect candidate inner arrow/function expressions inside `body.span`.
    struct CandidateClosure {
        span: Span,
        captures: Vec<SymbolId>,
        fn_decl_sym: Option<SymbolId>,
    }
    let mut candidates: Vec<CandidateClosure> = Vec::new();
    for node in semantic.nodes().iter() {
        let (f_span, fn_decl_sym) = match node.kind() {
            AstKind::ArrowFunctionExpression(arrow)
                if inside(arrow.span, body.span)
                    && !parallel_mapper_spans.contains(&arrow.span.start)
                    && !nested_step_spans.iter().any(|s| inside(arrow.span, *s)) =>
            {
                let mut scan = ClosureScan::default();
                scan.visit_arrow_function_expression(arrow);
                if scan.has_this || scan.has_super_or_meta {
                    continue;
                }
                (arrow.span, None)
            }
            AstKind::Function(func)
                if inside(func.span, body.span)
                    && func.span != workflow.span
                    && (func.is_expression() || (func.is_declaration() && func.id.is_some()))
                    && !func.generator
                    && !nested_step_spans.iter().any(|s| inside(func.span, *s)) =>
            {
                let parent = semantic.nodes().parent_kind(node.id());
                if matches!(parent, AstKind::MethodDefinition(_))
                    || matches!(parent, AstKind::ObjectProperty(prop) if prop.method)
                {
                    continue;
                }
                let mut scan = ClosureScan::default();
                if let Some(fbody) = &func.body {
                    for stmt in &fbody.statements {
                        scan.visit_statement(stmt);
                    }
                }
                if scan.has_super_or_meta {
                    continue;
                }
                let decl_sym = if func.is_declaration() {
                    func.id.as_ref().and_then(|id| id.symbol_id.get())
                } else {
                    None
                };
                (func.span, decl_sym)
            }
            _ => continue,
        };
        // Reject if the closure references any lowered helper, hook binding,
        // or (in non-Vercel standalone mode) any step/effect directly.
        let mut forbidden = false;
        for sym in compiler.helpers.keys().chain(compiler.helper_aliases.keys()) {
            if scoping
                .get_resolved_reference_ids(*sym)
                .iter()
                .any(|id| inside(semantic.reference_span(scoping.get_reference(*id)), f_span))
            {
                forbidden = true;
                break;
            }
        }
        if !forbidden && !compiler.eager_parallel {
            for sym in compiler.steps.keys().chain(compiler.effects.keys()) {
                if scoping
                    .get_resolved_reference_ids(*sym)
                    .iter()
                    .any(|id| inside(semantic.reference_span(scoping.get_reference(*id)), f_span))
                {
                    forbidden = true;
                    break;
                }
            }
        }
        if forbidden {
            continue;
        }
        let mut captures = Vec::new();
        let mut ok = true;
        for (&sym, binding) in &compiler.bindings {
            if inside(binding.span, f_span) {
                continue;
            }
            if !binding.refs.iter().any(|r| inside(*r, f_span)) {
                continue;
            }
            if potential_hook_symbols.contains(&sym)
                || compiler.helper_aliases.contains_key(&sym)
                || (binding.mutable && !boxable.contains_key(&sym))
            {
                ok = false;
                break;
            }
            captures.push(sym);
        }
        if ok {
            candidates.push(CandidateClosure {
                span: f_span,
                captures,
                fn_decl_sym,
            });
        }
    }

    // Drop any candidate that encloses a rejected inner closure referencing a
    // non-boxable outer var isn't needed because the inner unlifted closure's
    // references were already checked as part of the outer candidate's span!
    // Box all mutable bindings captured by any lifted closure.
    let mut boxed_symbols = BTreeSet::new();
    for cand in &candidates {
        for &sym in &cand.captures {
            if compiler.bindings[&sym].mutable {
                boxed_symbols.insert(sym);
            }
        }
    }
    for &sym in &boxed_symbols {
        if let Some(binding) = compiler.bindings.get_mut(&sym) {
            binding.boxed = true;
            let name = binding.name.clone();
            for id in scoping.get_resolved_reference_ids(sym) {
                let reference = scoping.get_reference(*id);
                let at = semantic.reference_span(reference);
                let parent = semantic.nodes().parent_kind(reference.node_id());
                let shorthand = matches!(parent, AstKind::ObjectProperty(property) if property.shorthand)
                    || matches!(parent, AstKind::AssignmentTargetPropertyIdentifier(_));
                let value = if shorthand {
                    format!("{}: {name}.v", quote(scoping.symbol_name(sym)))
                } else {
                    format!("{name}.v")
                };
                compiler.edits.insert(at.start, (at.end, value));
            }
        }
        if let Some(BoxKind::VarDecl {
            id_span,
            init_span,
            suspending_init,
        }) = boxable.get(&sym).copied()
            && !suspending_init
        {
            if let Some(init) = init_span {
                compiler
                    .prefixes
                    .entry(init.start)
                    .or_default()
                    .push("{ v: (".to_string());
                compiler
                    .suffixes
                    .entry(init.end)
                    .or_default()
                    .push(") }".to_string());
            } else {
                let name = compiler.bindings[&sym].name.clone();
                compiler
                    .edits
                    .insert(id_span.start, (id_span.end, format!("{name} = {{ v: void 0 }}")));
            }
        }
    }

    // Lift closures bottom-up (shortest span first) so nested closures become
    // factory calls inside their enclosing closure.
    candidates.sort_by_key(|c| (c.span.end - c.span.start, c.span.start));
    let mut lifted: Vec<LiftedClosure> = Vec::new();
    let env_name = format!("{}env", compiler.prefix);
    let fn_name = format!("{}fn", compiler.prefix);
    for cand in candidates {
        let id = format!("{closure_id_prefix}c{}", closure_factories.len());
        let capture_slots: BTreeMap<SymbolId, usize> = cand
            .captures
            .iter()
            .enumerate()
            .map(|(i, &sym)| (sym, i))
            .collect();
        let mut local_edits = compiler.edits.clone();
        for (&sym, &slot) in &capture_slots {
            let is_boxed = compiler.bindings[&sym].boxed;
            let expr = if is_boxed {
                format!("{env_name}[{slot}].v")
            } else {
                format!("{env_name}[{slot}]")
            };
            for ref_id in scoping.get_resolved_reference_ids(sym) {
                let reference = scoping.get_reference(*ref_id);
                let at = semantic.reference_span(reference);
                if !inside(at, cand.span) {
                    continue;
                }
                let parent = semantic.nodes().parent_kind(reference.node_id());
                let shorthand = matches!(parent, AstKind::ObjectProperty(property) if property.shorthand)
                    || matches!(parent, AstKind::AssignmentTargetPropertyIdentifier(_));
                let value = if shorthand {
                    format!("{}: {expr}", quote(scoping.symbol_name(sym)))
                } else {
                    expr.clone()
                };
                local_edits.insert(at.start, (at.end, value));
            }
        }
        // Substitute any direct child lifted closures inside `cand.span`.
        for child in &lifted {
            if !inside(child.span, cand.span) {
                continue;
            }
            // Only substitute direct children (skip grandchildren already
            // shadowed by a child's span).
            let shadowed = lifted
                .iter()
                .any(|other| other.span != child.span && inside(other.span, cand.span) && inside(child.span, other.span));
            if shadowed {
                continue;
            }
            let child_env = child
                .captures
                .iter()
                .map(|sym| {
                    if let Some(&slot) = capture_slots.get(sym) {
                        format!("{env_name}[{slot}]")
                    } else {
                        compiler.bindings[sym].name.clone()
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            let child_factory = format!(
                "({}[{}]([{child_env}]))",
                compiler.closures_var,
                quote(&child.id)
            );
            let child_rep = if let Some(sym) = child.fn_decl_sym {
                format!("const {} = {child_factory};", compiler.bindings[&sym].name)
            } else {
                child_factory
            };
            local_edits.insert(child.span.start, (child.span.end, child_rep));
        }
        let fn_source = compiler.render_with_edits(
            cand.span,
            &local_edits,
            &compiler.prefixes,
            &compiler.suffixes,
        );
        let factory = format!(
            "({env_name}) => {{ const {fn_name} = ({fn_source}); Object.defineProperty({fn_name}, Symbol.for('workflow.experimental.nodeContinuationClosure'), {{ value: {{ id: {}, env: {env_name} }}, enumerable: false }}); return {fn_name}; }}",
            quote(&id)
        );
        closure_factories.push((id.clone(), factory));
        compiler.closure_spans.push(cand.span);
        lifted.push(LiftedClosure {
            id,
            span: cand.span,
            captures: cand.captures,
            fn_decl_sym: cand.fn_decl_sym,
        });
    }
    // Replace top-level lifted closures in `compiler.edits`.
    for item in &lifted {
        let nested = lifted
            .iter()
            .any(|other| other.span != item.span && inside(item.span, other.span));
        if nested {
            continue;
        }
        let env_args = item
            .captures
            .iter()
            .map(|sym| compiler.bindings[sym].name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let factory_call = format!(
            "({}[{}]([{env_args}]))",
            compiler.closures_var,
            quote(&item.id)
        );
        let replacement = if let Some(sym) = item.fn_decl_sym {
            format!("const {} = {factory_call};", compiler.bindings[&sym].name)
        } else {
            factory_call
        };
        compiler
            .edits
            .insert(item.span.start, (item.span.end, replacement));
    }

    // Replace nested `'use step'` functions inside the companion with direct
    // `WORKFLOW_USE_STEP(stepId, () => ({ ...captured }))` calls so SWC never
    // sees duplicate `'use step'` directives in workflow mode.
    for nested in &nested_steps {
        let mut captured = Vec::new();
        for (&sym, binding) in &compiler.bindings {
            if inside(binding.span, nested.span) {
                continue;
            }
            if !binding.refs.iter().any(|r| inside(*r, nested.span)) {
                continue;
            }
            let orig_name = scoping.symbol_name(sym);
            let expr = if binding.boxed {
                format!("{}.v", binding.name)
            } else {
                binding.name.clone()
            };
            captured.push(format!("{}: {expr}", quote(orig_name)));
        }
        let proxy_expr = if captured.is_empty() {
            format!(
                "(globalThis[Symbol.for(\"WORKFLOW_USE_STEP\")]({}))",
                quote(&nested.step_id)
            )
        } else {
            format!(
                "(globalThis[Symbol.for(\"WORKFLOW_USE_STEP\")]({}, () => ({{ {} }})))",
                quote(&nested.step_id),
                captured.join(", ")
            )
        };
        let replacement = if let Some(sym) = nested.is_fn_decl {
            format!("const {} = {proxy_expr};", compiler.bindings[&sym].name)
        } else {
            proxy_expr
        };
        compiler
            .edits
            .insert(nested.span.start, (nested.span.end, replacement));
    }

    // Hoist `var` declarations inside `body.span` (e.g. bundler-emitted
    // `var _usingCtx$1 = _usingCtx()` inside `try { ... } finally { ... }`)
    // into `start` as `void 0` and rewrite `var x = init` to `x = init`.
    let mut hoisted_vars: Vec<SymbolId> = Vec::new();
    if eager_parallel {
        for node in semantic.nodes().iter() {
            let AstKind::VariableDeclaration(decl) = node.kind() else {
                continue;
            };
            if decl.kind != VariableDeclarationKind::Var || !inside(decl.span, body.span) {
                continue;
            }
            let mut cur = semantic.nodes().parent_id(node.id());
            let mut in_inner_fn = false;
            loop {
                match semantic.nodes().kind(cur) {
                    AstKind::Function(f) => {
                        if f.span != workflow.span {
                            in_inner_fn = true;
                        }
                        break;
                    }
                    AstKind::ArrowFunctionExpression(_) => {
                        in_inner_fn = true;
                        break;
                    }
                    _ => {}
                }
                let next = semantic.nodes().parent_id(cur);
                if next == cur {
                    break;
                }
                cur = next;
            }
            if in_inner_fn {
                continue;
            }
            let all_simple = decl
                .declarations
                .iter()
                .all(|d| matches!(d.id, BindingPattern::BindingIdentifier(_)));
            if all_simple {
                for d in &decl.declarations {
                    if let BindingPattern::BindingIdentifier(id) = &d.id
                        && let Some(sym) = id.symbol_id.get()
                    {
                        if parameter_symbols.insert(sym) {
                            hoisted_vars.push(sym);
                        }
                    }
                }
                if decl.declarations.iter().all(|d| d.init.is_some()) {
                    compiler
                        .edits
                        .insert(decl.span.start, (decl.span.start + 3, String::new()));
                } else if decl.declarations.iter().all(|d| d.init.is_none()) {
                    compiler
                        .edits
                        .insert(decl.span.start, (decl.span.end, ";".to_string()));
                }
            }
        }
    }

    let entry = compiler.state(None);
    for (pat_span, synth) in &destructured_params {
        compiler.observe(entry, *pat_span);
        compiler.states[entry].uses.insert(*synth);
        let pat_code = compiler.render(*pat_span);
        let synth_name = compiler.bindings[synth].name.clone();
        compiler.states[entry]
            .code
            .push(format!("let {pat_code} = {synth_name};"));
    }
    compiler.list(&body.statements, entry, None, None)?;
    for symbol in compiler
        .steps
        .keys()
        .chain(compiler.effects.keys())
        .chain(compiler.helpers.keys())
        .chain(compiler.helper_aliases.keys())
        .chain(compiler.hook_bindings.iter())
    {
        // In Vercel mode, top-level step functions and SDK effects are real
        // durable runtime proxies in module scope (and `canCapturePending`
        // prevents saving an inconsistent checkpoint if an untracked op is
        // pending), so passing or calling them directly is safe. Lowered
        // `hook_bindings` (replaced with correlation ID strings) and
        // `helper_aliases` (replaced with helper name strings) remain strict.
        if compiler.eager_parallel
            && (compiler.steps.contains_key(symbol)
                || compiler.effects.contains_key(symbol)
                || compiler.helpers.contains_key(symbol))
        {
            continue;
        }
        for reference in scoping.get_resolved_reference_ids(*symbol) {
            let span = semantic.reference_span(scoping.get_reference(*reference));
            if inside(span, body.span)
                && !compiler.awaited_references.contains(&span.start)
                && !compiler
                    .replay_spans
                    .iter()
                    .any(|region| inside(span, *region))
            {
                return Err(unsupported(
                    span,
                    "steps must be invoked through a transformed await",
                ));
            }
        }
    }
    compiler.find_live(&parameter_symbols)?;
    Ok((
        compiler.emit(&parameters, bound_this, this_binding, &hoisted_vars),
        compiler.called_helpers,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lowers_typed_hook_iterators_and_checkpoints_native_loop_entry() {
        let source = r#"
            import { defineHook as define } from "workflow";
            export const replies = define();
            async function forward(message) { "use step"; return message; }
            export async function workflow(video) {
                "use workflow";
                const messages = replies.create({ token: "thread" });
                for await (const message of messages) {
                    await forward(message);
                    break;
                }
                if (video) {
                    for (const model of models) {
                        await externalProvider(model);
                    }
                }
                return await forward("done");
            }
        "#;
        let ids = BTreeMap::from([(
            "forward".to_string(),
            "step//./workflow//forward".to_string(),
        )]);
        let path = Path::new("workflow.js");
        let output = compile(source, path, "workflow", Output::Vercel(&ids)).unwrap();
        assert!(output.contains("kind:'open-hook'"));
        assert!(output.contains("@workflow/hook-next"));
        assert!(output.contains("kind:'native-region'"));
        let mutated = source.replace(
            "export const replies = define();",
            "export const replies = define(); replies.create = otherFactory;",
        );
        // Once `replies.create` is mutated, it must NOT be lowered as a
        // durable `@workflow/hook-next` iterator; general `for await` drives
        // it via `dynamic-call` instead.
        let mutated_out = compile(&mutated, path, "workflow", Output::Vercel(&ids)).unwrap();
        assert!(!mutated_out.contains("kind:'open-hook'"));
        assert!(!mutated_out.contains("@workflow/hook-next"));
        assert!(mutated_out.contains("kind:'dynamic-call'"));
    }

    #[test]
    fn resolves_imported_steps_by_module_and_export_even_when_aliased() {
        let source = r#"
            import { post as postSlack } from "./slack";
            import { post as postAudit } from "./audit";
            export async function workflow(message) {
                "use workflow";
                return await Promise.all([postSlack(message), postAudit(message)]);
            }
        "#;
        let ids = BTreeMap::from([
            (
                "./slack#post".to_string(),
                "step//./slack//post".to_string(),
            ),
            (
                "./audit#post".to_string(),
                "step//./audit//post".to_string(),
            ),
        ]);
        let path = Path::new("workflow.js");
        let output = compile(source, path, "workflow", Output::Vercel(&ids)).unwrap();
        assert!(output.contains(r#"["postSlack"]: "step//./slack//post""#));
        assert!(output.contains(r#"["postAudit"]: "step//./audit//post""#));
        assert!(compile(source, path, "workflow", Output::Vercel(&BTreeMap::new())).is_err());
    }

    #[test]
    fn lifts_closures_boxes_mutable_captures_and_registers_local_classes() {
        let source = r#"
            class Box {
                constructor(value) { this.value = value; }
                read() { return this.value; }
            }
            async function reserveSeats(accountId, seats) { "use step"; return accountId + ":" + seats; }
            async function releaseSeats(accountId, reservationId) { "use step"; return reservationId; }
            async function charge(accountId) { "use step"; return accountId; }
            export async function sagaWorkflow(accountId, seats) {
                "use workflow";
                let count = 0;
                const inc = (n) => { count += n; return count; };
                const get = () => count;
                const makeAdder = (x) => (y) => x + y;
                const addFive = makeAdder(5);
                const box = new Box(42);
                const compensations = [];
                try {
                    const reservationId = await reserveSeats(accountId, seats);
                    inc(1);
                    compensations.push(() => releaseSeats(accountId, reservationId));
                    await charge(accountId);
                    return [get(), addFive(3), box.read()];
                } catch (err) {
                    for (const compensate of compensations.reverse()) {
                        await compensate();
                    }
                    return ["rolled_back", get(), box.read()];
                }
            }
        "#;
        let ids = BTreeMap::from([
            ("reserveSeats".to_string(), "step//./saga//reserveSeats".to_string()),
            ("releaseSeats".to_string(), "step//./saga//releaseSeats".to_string()),
            ("charge".to_string(), "step//./saga//charge".to_string()),
        ]);
        let path = Path::new("saga.js");
        let output = compile(source, path, "sagaWorkflow", Output::Vercel(&ids)).unwrap();
        assert!(output.contains("nodeContinuationClosure"));
        assert!(output.contains("closures:"));
        assert!(output.contains(r#"classes: { ["Box"]: Box }"#));
        assert!(output.contains("{ v: (0) }"));
        assert!(output.contains("kind:'native-region'"));
    }

    #[test]
    fn compiles_async_map_promise_all_with_closed_over_mutation() {
        let source = r#"
            async function fetchOrder(id) { "use step"; return { status: "completed", id }; }
            export async function processOrders(orderIds) {
                "use workflow";
                let successCount = 0;
                await Promise.all(orderIds.map(async (orderId) => {
                    const order = await fetchOrder(orderId);
                    if (order.status === "completed") {
                        successCount++;
                    }
                }));
                return successCount;
            }
        "#;
        let ids = BTreeMap::from([(
            "fetchOrder".to_string(),
            "step//./orders//fetchOrder".to_string(),
        )]);
        let path = Path::new("orders.js");
        let output = compile(source, path, "processOrders", Output::Vercel(&ids)).unwrap();
        assert!(output.contains("kind:'native-region'"));
        assert!(output.contains("nodeContinuationClosure"));
    }

    #[test]
    fn compiles_nested_use_step_with_manifest_id_and_rejects_without_id() {
        let source = r#"
            export async function workflow(x) {
                "use workflow";
                const factor = 3;
                const nested = async (y) => {
                    "use step";
                    return (x + y) * factor;
                };
                return await nested(4);
            }
        "#;
        let path = Path::new("nested.js");
        let err = compile(source, path, "workflow", Output::Vercel(&BTreeMap::new())).unwrap_err();
        assert!(err.to_string().contains("nested 'use step'"));
        let ids = BTreeMap::from([(
            "workflow/nested".to_string(),
            "step//./nested//workflow/nested".to_string(),
        )]);
        let out = compile(source, path, "workflow", Output::Vercel(&ids)).unwrap();
        assert!(out.contains("WORKFLOW_USE_STEP"));
        assert!(out.contains("step//./nested//workflow/nested"));
        // The companion must NOT contain a duplicate 'use step' directive.
        let companion_part = out.split("nodeContinuation").nth(1).unwrap();
        assert!(!companion_part.contains("use step"));
    }

    #[test]
    fn compiles_tsx_workflow_files() {
        let source = r#"
            async function renderStep(name: string) {
                "use step";
                return <div>Hello {name}</div>;
            }
            export async function reactWorkflow(name: string) {
                "use workflow";
                return await renderStep(name);
            }
        "#;
        let ids = BTreeMap::from([(
            "renderStep".to_string(),
            "step//./render//renderStep".to_string(),
        )]);
        let out = compile(source, Path::new("render.tsx"), "reactWorkflow", Output::Vercel(&ids)).unwrap();
        assert!(out.contains("reactWorkflow[Symbol.for('workflow.experimental.nodeContinuation')]"));
    }

    #[test]
    fn compiles_default_params_and_static_class_workflows() {
        let source = r#"
            import { sleep } from "workflow";
            async function add(a, b) { "use step"; return a + b; }
            export async function sleeping(durationMs = 10000) {
                "use workflow";
                await sleep(durationMs);
                return durationMs;
            }
            export class Service {
                static multiplier = 10;
                static async compute(x) {
                    "use workflow";
                    const v = await add(x, this.multiplier);
                    return v;
                }
            }
        "#;
        let ids = BTreeMap::from([("add".to_string(), "step//./svc//add".to_string())]);
        let path = Path::new("svc.js");
        let sleep_out = compile(source, path, "sleeping", Output::Vercel(&ids)).unwrap();
        assert!(sleep_out.contains("= 10000"));
        let static_out = compile(source, path, "Service.compute", Output::Vercel(&ids)).unwrap();
        assert!(static_out.contains("Service.compute[Symbol.for('workflow.experimental.nodeContinuation')]"));
        assert!(static_out.contains(".bind(Service)"));
    }

    #[test]
    fn compiles_external_library_module_with_class_methods_and_async_generator() {
        let source = r#"
            async function doModelStep(messages) { "use step"; return { text: "hi", done: true }; }
            export async function* modelLoop({ prompt, maxTurns = 3 }) {
                let turn = 0;
                while (turn < maxTurns) {
                    const res = await doModelStep(prompt);
                    const feedback = yield res;
                    if (res.done || feedback === "stop") return turn + 1;
                    turn++;
                }
                return turn;
            }
            export class MiniAgent {
                constructor(name) { this.name = name; }
                async run(prompt) {
                    const iter = modelLoop({ prompt });
                    let r = await iter.next();
                    const outputs = [];
                    while (!r.done) {
                        outputs.push(r.value.text);
                        r = await iter.next("stop");
                    }
                    return { agent: this.name, outputs, turns: r.value };
                }
            }
        "#;
        let ids = BTreeMap::from([(
            "doModelStep".to_string(),
            "step//./agent//doModelStep".to_string(),
        )]);
        let out = compile_module(source, Path::new("node_modules/pkg/agent.js"), &ids).unwrap();
        assert!(out.contains("nodeContinuationClasses"));
        assert!(out.contains("nodeContinuationPrograms"));
        assert!(out.contains("MiniAgent.prototype.run"));
        assert!(out.contains("kind:'yield'"));
        assert!(out.contains("kind:'dynamic-call'"));
        assert!(out.contains("__makeResumableAsyncGen"));
    }

    #[test]
    fn compiles_direct_hook_methods_and_workflow_value_refs() {
        let source = r#"
            import { createHook, sleep } from "workflow";
            import { start } from "workflow/api";
            async function work(x) { "use step"; return x + 1; }
            export async function childWf(v) {
                "use workflow";
                return await work(v);
            }
            export async function hookMethodsWf(token) {
                "use workflow";
                const unread = createHook({ token: token + ":unread" });
                const h = createHook({ token });
                const run = await start(childWf, [unread.token]);
                const res = await Promise.race([
                    h.then((p) => p),
                    sleep(1000).then(() => "timeout"),
                ]);
                h.dispose();
                return { res, child: await run.returnValue };
            }
        "#;
        let ids = BTreeMap::from([("work".to_string(), "step//./h//work".to_string())]);
        let out = compile(source, Path::new("h.js"), "hookMethodsWf", Output::Vercel(&ids)).unwrap();
        assert!(out.contains("hookMethodsWf[Symbol.for('workflow.experimental.nodeContinuation')]"));
    }
}
