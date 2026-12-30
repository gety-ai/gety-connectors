@mona commented on this pull request.  

\> +    let burn = self.fuel.checked_sub(rate)  
\> +        .unwrap_or(0);  

Should this saturate instead? With \`rate > fuel\` we silently report a full burn. Something like:  

\`\`\`rust  
let burn = self.fuel.saturating_sub(rate);  
\`\`\`  

In src/engine/thrust.rs:  

    I kept unwrap_or to match the old engine  

\--  
Reply to this email directly or view it on GitHub:  
<https://github.com/acme/rocket/pull/412#discussion_r1880011>  
You are receiving this because you were mentioned.  

Message ID: \<acme/rocket/pull/412/review/2500001@github.com>
