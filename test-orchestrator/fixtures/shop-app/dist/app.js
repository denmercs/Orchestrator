function e(t){return`$${(t/10).toFixed(2)}`}document.querySelector("#show-price").addEventListener("click",async()=>{await fetch("/api/stock"),document.querySelector("#price").textContent=e(1999)});
//# sourceMappingURL=app.js.map
