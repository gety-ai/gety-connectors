**@mona** commented on this pull request.

---

In [src/engine/thrust.rs](https://github.com/acme/rocket/pull/412#discussion_r1880011):

```
> +    let burn = self.fuel.checked_sub(rate)
> +        .unwrap_or(0);
```

Should this saturate instead? With `rate > fuel` we silently report a full burn. Something like:

```
let burn = self.fuel.saturating_sub(rate);
if burn == 0 {
    return Err(ThrustError::Empty);
}
```

> I kept `unwrap_or` to match the old engine

Fair, but see [#377](https://github.com/acme/rocket/issues/377). Two follow-ups:

- add a test for `rate == fuel`
- update **CHANGELOG.md**
  - under *Fixed*

—  
Reply to this email directly, [view it on GitHub](https://github.com/acme/rocket/pull/412#pullrequestreview-2500001), or [unsubscribe](https://github.com/notifications/unsubscribe-auth/AAAA).  
You are receiving this because you were mentioned.
